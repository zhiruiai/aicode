import assert from 'node:assert/strict'
import test from 'node:test'
import { boot, createHarness, database, sessions } from '../src/index.ts'

test('session summaries reject stale revisions and stale rewrites, and follow only matching forks', async (t) => {
  const app = await boot([database(), sessions])
  t.after(app.fiber.dispose)
  const store = app.sessions
  for (const prompt of ['first', 'second'])
    await store.turn('main', prompt, async () => ({ answer: 'done' }))
  assert.throws(() => store.saveSummary('main', 1, 0, 'stale'))
  store.saveSummary('main', 2, 0, 'v1')
  assert.throws(() => store.saveSummary('main', 2, 0, 'stale'))
  store.saveSummary('main', 2, 1, 'v2')
  store.fork('main', 'short', 1)
  store.fork('main', 'full')
  assert.equal(store.summary('short'), undefined)
  assert.deepEqual(store.summary('full'), { revision: 2, version: 2, text: 'v2' })
  assert.equal(store.export('main').length, 2)
})

test('manual compaction takes a bounded tool-free snapshot and keeps newer turns after the summary', async (t) => {
  const inputs: string[] = []
  const app = await createHarness({
    model: {
      async complete({ messages, tools, maxTokens }) {
        inputs.push(JSON.stringify(messages))
        if (!tools.length) {
          assert.ok(maxTokens <= 512)
          return {
            content: 'retained decision and secret',
            calls: [],
            usage: { input: 150, output: 12, cached: 0 },
          }
        }
        return { content: 'next reply', calls: [] }
      },
    },
  })
  t.after(app.fiber.dispose)
  await app.sessions.turn('main', 'old prompt secret', async () => ({ answer: 'old reply' }))
  const result = await app.agent.compact('main', {
    instructions: 'keep decisions',
    mask: (text) => text.replaceAll('secret', '[redacted]'),
  })
  assert.equal(result.method, 'model')
  assert.equal(result.revision, 1)
  assert.equal(result.usage.output, 12)
  assert.equal(result.text, 'retained decision and [redacted]')
  assert.match(inputs[0]!, /keep decisions/)
  assert.match(inputs[0]!, /old prompt/)
  assert.doesNotMatch(inputs[0]!, /secret/)
  await app.agent.run('next question', { session: 'main' })
  await app.agent.run('last question', { session: 'main' })
  assert.match(inputs[2]!, /retained decision/)
  assert.match(inputs[2]!, /next question/)
  assert.doesNotMatch(inputs[2]!, /old prompt|old reply/)
  assert.equal(app.sessions.export('main').length, 3)
})

test('the current credential filter covers summaries and imported history before reuse', async (t) => {
  let transcript = ''
  const app = await createHarness({
    model: {
      async complete({ messages }) {
        transcript = messages[1]?.content ?? ''
        return { content: 'done', calls: [] }
      },
    },
  })
  t.after(app.fiber.dispose)
  await app.sessions.turn('main', 'first', async () => ({ answer: 'done' }))
  app.sessions.saveSummary('main', 1, 0, 'previous credential')
  await app.sessions.turn('main', 'new credential', async () => ({ answer: 'reply credential' }))
  await app.agent.run('continue', {
    session: 'main',
    mask: (s) => s.replaceAll('credential', '[redacted]'),
  })
  assert.doesNotMatch(transcript, /credential/)
  assert.equal(transcript.match(/\[redacted\]/g)?.length, 3)
})

test('history pressure compacts locally without another request or loss of the first decision', async (t) => {
  const reports: string[] = []
  const seen: string[] = []
  const app = await createHarness({
    contextTokens: 4000,
    model: {
      async complete({ messages }) {
        seen.push(JSON.stringify(messages))
        return {
          content: seen.length === 1 ? 'secret ' + 'x'.repeat(4000) + ' end marker' : 'done',
          calls: [],
        }
      },
    },
  })
  t.after(app.fiber.dispose)
  app.on('agent/compact', (name, revision) => reports.push(name + '-' + revision))
  const options = {
    session: 'auto',
    mask: (text: string) => text.replaceAll('secret', '[redacted]'),
  }
  await app.agent.run('choose sqlite', options)
  assert.deepEqual(reports, ['auto-1'])
  const saved = app.sessions.summary('auto')!
  assert.match(saved.text, /choose sqlite/)
  assert.doesNotMatch(saved.text, /secret/)
  await app.agent.run('continue', options)
  assert.equal(seen.length, 2)
  assert.match(seen[1]!, /choose sqlite/)
  assert.match(seen[1]!, /end marker/)
  assert.equal(app.sessions.export('auto').length, 2)
})

test('a full older history does not push the latest request and answer out of the next context', async (t) => {
  const latest = 'Preserve the public tuple API'
  const answer = 'Updated tuple.ts. ' + 'm'.repeat(630) + ' Tests passed.'
  let view = ''
  const app = await createHarness({
    model: {
      async complete({ messages }) {
        if (!view) {
          view = 'first'
          return { content: answer, calls: [] }
        }
        view = messages[1]?.content ?? ''
        return { content: 'done', calls: [] }
      },
    },
  })
  t.after(app.fiber.dispose)
  for (let i = 0; i < 40; i++)
    await app.sessions.turn('many', 'decision-' + i, async () => ({ answer: 'x'.repeat(2000) }))
  await app.agent.run(latest, { session: 'many' })
  await app.agent.run('continue', { session: 'many' })
  assert.ok(view.includes(latest))
  assert.ok(view.includes(answer))
  assert.ok(view.includes('decision-0'))
})

test('a failed summary request falls back locally and never exposes the failure or raw key', async (t) => {
  const app = await createHarness({
    model: {
      async complete() {
        throw Error('private provider failure')
      },
    },
  })
  t.after(app.fiber.dispose)
  await app.sessions.turn('main', 'goal key-value', async () => ({ answer: 'implement parser' }))
  const result = await app.agent.compact('main', {
    mask: (s) => s.replaceAll('key-value', '[redacted]'),
  })
  assert.equal(result.method, 'local')
  assert.match(result.text, /implement parser/)
  assert.doesNotMatch(JSON.stringify(result), /private provider|key-value/)
  assert.ok(result.estimated && result.usage.input + result.usage.output <= 8192)
})

test('cancellation, intervening turns and reused names never publish a late summary', async (t) => {
  for (const action of ['abort', 'append', 'replace']) {
    const start = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<void>()
    const app = await createHarness({
      model: {
        async complete() {
          start.resolve()
          await finish.promise
          return { content: 'stale', calls: [] }
        },
      },
    })
    t.after(app.fiber.dispose)
    await app.sessions.turn('main', 'first', async () => ({ answer: 'saved' }))
    const stop = new AbortController()
    const task = app.agent.compact('main', { signal: stop.signal })
    await start.promise
    if (action === 'abort') stop.abort()
    else {
      if (action === 'replace') app.sessions.rename('main', 'renamed')
      await app.sessions.turn('main', 'second', async () => ({ answer: 'new' }))
    }
    finish.resolve()
    await assert.rejects(task, action === 'abort' ? { name: 'AbortError' } : /changed/)
    assert.equal(app.sessions.summary('main'), undefined)
  }
})
