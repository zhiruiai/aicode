import assert from 'node:assert/strict'
import test from 'node:test'
import { createHarness } from '../src/index.ts'

test('corrections after tool results and a proposed answer stay in one completed turn', async (t) => {
  let step = 0
  const corrections = ['first correction', 'follow-up secret']
  const app = await createHarness({
    model: {
      async complete({ messages }) {
        step++
        if (step === 1)
          return {
            content: '',
            calls: [{ name: 'read', arguments: '{"path":"package.json","limit":1}', id: 'read' }],
          }
        if (step === 2) {
          assert.deepEqual(
            messages.slice(-3).map((m) => m.role),
            ['assistant', 'tool', 'user'],
          )
          assert.equal(messages.at(-1)?.content, 'first correction')
          return { content: 'first answer', calls: [] }
        }
        assert.equal(messages.at(-1)?.content, 'follow-up secret')
        assert.equal(messages.at(-2)?.content, 'first answer')
        return { content: 'correct secret', calls: [] }
      },
    },
  })
  t.after(app.fiber.dispose)
  const result = await app.agent.run('initial', {
    session: 'main',
    steer: () => corrections.shift(),
    mask: (value) => value.replaceAll('secret', '[redacted]'),
  })
  assert.equal(result.steps, 3)
  const saved = app.sessions.export('main')
  assert.equal(saved.length, 1)
  assert.match(saved[0]!.prompt, /initial[\s\S]+first correction[\s\S]+follow-up \[redacted\]/)
  assert.equal(saved[0]!.answer, 'correct [redacted]')
})

test('a correction beside a large tool result keeps a complete protocol round in a tight window', async (t) => {
  let step = 0
  const app = await createHarness({
    contextTokens: 2500,
    model: {
      async complete({ messages }) {
        if (!step++)
          return {
            content: '',
            calls: [
              { name: 'read', id: '1', arguments: '{"path":"package-lock.json","limit":200}' },
            ],
          }
        assert.deepEqual(
          messages.slice(-3).map((x) => x.role),
          ['assistant', 'tool', 'user'],
        )
        assert.match(messages.at(-2)!.content, /aicode-harness/)
        return { content: 'ok', calls: [] }
      },
    },
  })
  t.after(app.fiber.dispose)
  const notes = ['a'.repeat(1400)]
  await app.agent.run('read lock', { steer: () => notes.shift() })
})

test('a checkpoint keeps corrections received both before and during the checkpoint', async (t) => {
  const updates = ['keep the export', 'test the API']
  let step = 0
  const app = await createHarness({
    model: {
      async complete({ messages }) {
        if (++step === 1) return { content: 'draft', calls: [] }
        if (step === 2)
          return {
            content: '',
            calls: [{ name: 'checkpoint', id: 'p', arguments: '{"note":"ready"}' }],
          }
        assert.match(messages[1]!.content, /ready/)
        assert.deepEqual(messages.slice(-2), [
          { role: 'user', content: 'keep the export' },
          { role: 'user', content: 'test the API' },
        ])
        return { content: 'done', calls: [] }
      },
    },
  })
  t.after(app.fiber.dispose)
  await app.agent.run('implement', { steer: () => updates.shift() })
  assert.equal(step, 3)
})

test('a last-step correction cannot bypass limits or commit a stale answer', async (t) => {
  const app = await createHarness({
    steps: 1,
    model: {
      async complete() {
        return { content: 'stale', calls: [] }
      },
    },
  })
  t.after(app.fiber.dispose)
  await assert.rejects(
    app.agent.run('start', { session: 's', steer: () => 'changed' }),
    /Step limit/,
  )
  assert.equal(app.sessions.revision('s'), 0)
})
