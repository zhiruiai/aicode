import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { boot } from '../src/core/index.ts'
import { database, sessions } from '../src/plugins/state.ts'

test('a completed exchange survives restart, failed or concurrent work never contaminates the session', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'aicode-state-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const plugins = [database(join(dir, 'test.db')), sessions]
  const app = await boot(plugins)
  await app.sessions.turn('main', 'hello', async (history) => {
    assert.deepEqual(history, [])
    await assert.rejects(
      app.sessions.turn('main', 'conflict', async () => ({ answer: 'bad' })),
      /busy/,
    )
    return { answer: 'hi', reasoning: 'private' }
  })
  await assert.rejects(
    app.sessions.turn('main', 'broken', async () => {
      throw Error('cancel')
    }),
    /cancel/,
  )
  await app.fiber.dispose()
  const other = await boot(plugins)
  try {
    assert.deepEqual(other.sessions.history('main'), [{ prompt: 'hello', answer: 'hi' }])
    assert.deepEqual(other.sessions.history('unrelated'), [])
  } finally {
    await other.fiber.dispose()
  }
})

test('session privacy is independent from persistent snapshot storage', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'aicode-private-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'history.db')
  const { createHarness } = await import('../src/index.ts')
  const base = {
    root: dir,
    databasePath: path,
    snapshots: true,
    model: {
      async complete() {
        return { content: 'answer', calls: [] }
      },
    },
  }
  const app = await createHarness({ ...base, temporarySessions: true })
  await app.agent.run('private prompt', { session: 'transient' })
  assert.equal(app.sessions.history('transient').length, 1)
  await app.fiber.dispose()
  const fresh = await createHarness(base)
  try {
    assert.deepEqual(fresh.sessions.history('transient'), [])
  } finally {
    await fresh.fiber.dispose()
  }
})
