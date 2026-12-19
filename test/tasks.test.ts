import assert from 'node:assert/strict'
import { mkdtempDisposable, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createHarness, type Model } from '../src/index.ts'
import { errorText } from '../src/shared.ts'
const temporary = () => mkdtempDisposable(join(tmpdir(), 'aicode-tasks-'))
const action = (name: string, args: object) => ({ id: name, name, arguments: JSON.stringify(args) })
const session = 'multi'
const failure = {
  async complete() {
    throw Error('offline')
  },
}

test('interrupted edits produce a bounded redacted draft across restarts and recheck failed files', async () => {
  await using dir = await temporary()
  const databasePath = join(dir.path, 'sessions.db')
  const options = { root: dir.path, databasePath, write: true, checkCode: true, tasks: true }
  let step = 0
  let update = 'correct this too'
  const ctx = await createHarness({
    ...options,
    model: {
      async complete() {
        if (step++) throw Error('offline')
        return {
          content: 'private response',
          reasoning: 'private thought',
          calls: [
            action('plan', { steps: ['private plan', 'Check'], done: 0 }),
            action('write', {
              path: './source.ts',
              content: 'export const x = ; // private source',
            }),
          ],
        }
      },
    },
  })
  try {
    await assert.rejects(
      ctx.agent.run('secret shell data\nbuild it', {
        session,
        recoveryPrompt: 'build it Bearer fake-credential',
        steer: () => {
          const value = update
          update = ''
          return value
        },
      }),
      /offline/,
    )
    assert.deepEqual(ctx.sessions.history(session), [])
    assert.equal(ctx.tasks.draft('separate'), undefined)
  } finally {
    await ctx.fiber.dispose()
  }
  assert.doesNotMatch(
    (await readFile(databasePath)).toString(),
    /private (response|thought|plan|source)|fake-credential|secret shell data/,
  )
  let attempts = 0
  const app = await createHarness({
    ...options,
    model: {
      async complete({ messages }) {
        if (++attempts === 1) {
          assert.match(JSON.stringify(messages), /TS1109/)
          return {
            content: '',
            calls: [action('edit', { path: 'source.ts', old: 'x = ;', new: 'x = 1;' })],
          }
        }
        return { content: 'fixed', calls: [] }
      },
    },
  })
  await using _closed = { [Symbol.asyncDispose]: app.fiber.dispose }
  const draft = app.tasks.draft(session)!
  assert.match(draft, /source\.ts/)
  assert.match(draft, /build it/)
  assert.match(draft, /correct this too/)
  assert.doesNotMatch(draft, /private|fake-credential|secret shell data/)
  assert.equal(attempts, 0)
  assert.equal((await app.agent.run(draft, { session })).answer, 'fixed')
  assert.equal(
    app.sessions.history(session)[0]?.prompt,
    'build it Bearer [redacted]\n\ncorrect this too',
  )
  assert.equal(app.tasks.draft(session), undefined)
  await assert.rejects(app.agent.run(draft, { session }), (e: unknown) =>
    /expired/.test(errorText(e)),
  )
  assert.equal(attempts, 2)
})

test('plan survives checkpoint, can advance without repeating labels and is scoped to a run', async () => {
  const events: string[] = []
  let step = 0
  const model: Model = {
    async complete({ messages }) {
      const input = JSON.stringify(messages)
      switch (++step) {
        case 1:
          return {
            content: '',
            calls: [action('plan', { steps: ['Design', 'Check API'], done: 0 })],
          }
        case 2:
          return { content: '', calls: [action('checkpoint', { note: 'saved' })] }
        case 3:
          assert.match(input, /Design/)
          assert.match(input, /saved/)
          return { content: '', calls: [action('plan', { done: 1 })] }
        case 4:
          assert.match(input, /Check API/)
          break
        case 5:
          assert.doesNotMatch(input, /Check API/)
      }
      return { content: 'done', calls: [] }
    },
  }
  const app = await createHarness({ model, tasks: true })
  await using _closed = { [Symbol.asyncDispose]: app.fiber.dispose }
  app.on('task/plan', (plan) => {
    if (plan) events.push(plan.done + '/' + plan.steps.length)
  })
  await app.agent.run('multi-step', { session })
  await app.agent.run('short')
  assert.deepEqual(events, ['0/2', '1/2'])
  assert.equal(app.tasks.draft(session), undefined)
})

test('temporary sessions and successful turns do not leave recoverable data in shared storage', async () => {
  await using dir = await temporary()
  const databasePath = join(dir.path, 'store.db')
  const options = { root: dir.path, databasePath, model: failure, tasks: true }
  const first = await createHarness({ ...options, temporarySessions: true })
  try {
    await assert.rejects(first.agent.run('temporary secret', { session }), /offline/)
    assert.match(first.tasks.draft(session)!, /temporary secret/)
  } finally {
    await first.fiber.dispose()
  }
  const app = await createHarness(options)
  await using _closed = { [Symbol.asyncDispose]: app.fiber.dispose }
  assert.equal(app.tasks.draft(session), undefined)
  assert.doesNotMatch((await readFile(databasePath)).toString(), /temporary secret/)
  await assert.rejects(app.agent.run('failed', { session }), /offline/)
  const second = await createHarness({
    ...options,
    tasks: false,
    model: {
      async complete() {
        return { content: 'ok', calls: [] }
      },
    },
  })
  await using _closeSecond = { [Symbol.asyncDispose]: second.fiber.dispose }
  await second.agent.run('new task', { session })
  assert.equal(app.tasks.draft(session), undefined)
})

test('recovery rechecks a failed trusted check without replaying the write or leaking joined secrets', async () => {
  await using dir = await temporary()
  let approvals = 0,
    checks = 0,
    step = 0
  const app = await createHarness({
    root: dir.path,
    tasks: true,
    write: true,
    verify: ['node', '--check', 'file.js'],
    async approveFile() {
      approvals++
      return true
    },
    model: {
      async complete({ messages }) {
        if (!step++)
          return {
            content: '',
            calls: [action('write', { path: 'file.js', content: 'const x = ;' })],
          }
        if (step === 2) throw Error('interrupted')
        assert.match(JSON.stringify(messages), /Verification failed/)
        return { content: 'finished', calls: [] }
      },
    },
  })
  await using _closed = { [Symbol.asyncDispose]: app.fiber.dispose }
  app.on('verification/end', () => {
    checks++
  })
  await assert.rejects(
    app.agent.run('secret-\u0007fixture', {
      session,
      mask: (text) => text.replaceAll('secret-fixture', 'hidden'),
    }),
    /interrupted/,
  )
  const draft = app.tasks.draft(session)!
  assert.doesNotMatch(draft, /secret-fixture/)
  assert.equal(checks, 1)
  await assert.rejects(app.agent.run(draft, { session }), /Verification failed/)
  assert.equal(checks, 2)
  assert.equal(approvals, 1)
  assert.deepEqual(app.sessions.history(session), [])
})

test('interruption between file publication and result delivery preserves the uncertain path for verification', async () => {
  await using dir = await temporary()
  const controller = new AbortController()
  const app = await createHarness({
    root: dir.path,
    tasks: true,
    checkCode: true,
    write: true,
    verify: ['node', '--version'],
    model: {
      async complete({ messages }) {
        if (!controller.signal.aborted)
          return { content: '', calls: [action('write', { path: 'x.ts', content: 'const x = ;' })] }
        assert.match(JSON.stringify(messages), /Verification passed/)
        assert.match(JSON.stringify(messages), /TS1109/)
        return { content: 'premature', calls: [] }
      },
    },
  })
  await using _closed = { [Symbol.asyncDispose]: app.fiber.dispose }
  // Simulate an abrupt stop after publication but before tool/end reaches subscribers.
  app.on('tool/dispatch', (_call, _access, signal) => {
    signal.throwIfAborted()
    controller.abort()
  })
  await assert.rejects(app.agent.run('write', { session, signal: controller.signal }), /abort/)
  const draft = app.tasks.draft(session)!
  assert.match(draft, /未确认操作 1/)
  assert.match(draft, /x\.ts/)
  const { writeFile } = await import('node:fs/promises')
  await writeFile(join(dir.path, 'x.ts'), 'const x = ;')
  await assert.rejects(app.agent.run(draft, { session }), /TS1109/)
})

test('a slow external check does not erase concurrent diagnostics appended to a tool result', async () => {
  await using dir = await temporary()
  const app = await createHarness({
    root: dir.path,
    write: true,
    verify: ['node', '--version'],
    model: failure,
  })
  await using _closed = { [Symbol.asyncDispose]: app.fiber.dispose }
  app.on('tools/complete', async (results) => {
    await new Promise<void>((resolve) => setImmediate(resolve))
    results[0]!.content += '\nlocal diagnostic'
  })
  const [result] = await app.tools.batch(
    [action('write', { path: 'a.txt', content: 'abc' })],
    new AbortController().signal,
  )
  assert.match(result!.content, /local diagnostic/)
  assert.match(result!.content, /Verification passed/)
})

test('resumed checks are user data, redacted and excluded from system prompts after rename', async () => {
  await using dir = await temporary()
  let calls = 0
  const app = await createHarness({
    root: dir.path,
    tasks: true,
    write: true,
    verify: ['node', '-e', "console.error('check-sentinel');process.exitCode=1"],
    model: {
      async complete({ messages }) {
        switch (++calls) {
          case 1:
            break
          case 2:
            return { content: '', calls: [action('write', { path: 'f.txt', content: 'one' })] }
          case 3:
            throw Error('offline')
          case 4:
            assert.doesNotMatch(messages[0]!.content, /Verification failed|check-sentinel/)
            assert.match(messages[1]!.content, /Verification failed/)
            assert.doesNotMatch(JSON.stringify(messages), /check-sentinel/)
        }
        return { content: 'ok', calls: [] }
      },
    },
  })
  await using _closed = { [Symbol.asyncDispose]: app.fiber.dispose }
  await app.agent.run('start', { session })
  await assert.rejects(app.agent.run('fix', { session }), /offline/)
  app.sessions.rename(session, 'new')
  const draft = app.tasks.draft('new')!
  assert.match(draft, /f\.txt/)
  assert.equal(app.tasks.draft(session), undefined)
  await assert.rejects(
    app.agent.run(draft, { session: 'new', mask: (s) => s.replaceAll('check-sentinel', 'hidden') }),
    /Verification failed/,
  )
})
