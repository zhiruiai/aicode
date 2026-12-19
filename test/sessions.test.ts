import assert from 'node:assert/strict'
import { mkdtempDisposable } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { boot } from '../src/core/index.ts'
import { database, sessionStore } from '../src/plugins/state.ts'

async function open(path = ':memory:', temporary = false) {
  const app = await boot([database(path), sessionStore(temporary)])
  const store = app.sessions
  return {
    store,
    add: (name: string, value: string) =>
      store.turn(name, value, async () => ({ answer: 'reply ' + value })),
    [Symbol.asyncDispose]: async () => {
      await app.fiber.dispose()
    },
  }
}

test('export retains every completed exchange, while prompt history stays bounded', async () => {
  await using app = await open()
  for (let n = 1; n <= 40; n++) await app.add('long', String(n))
  const history = app.store.history('long')
  assert.equal(history.length, 32)
  assert.equal(app.store.revision('long'), 40)
  assert.equal(app.store.revision('new'), 0)
  assert.equal(history[0]?.prompt, '9')
  const all = app.store.export('long')
  assert.equal(all.length, 40)
  assert.deepEqual(all[0], { prompt: '1', answer: 'reply 1' })
  assert.deepEqual(all.slice(8), history)
  assert.deepEqual(app.store.list(), [{ name: 'long', turns: 40 }])
})

test('fork copies a complete prefix atomically and never replaces a target', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'aicode-branches-'))
  const path = join(dir.path, 'state.db')
  await using a = await open(path)
  await using b = await open(path)
  await a.add('main', 'one')
  await a.add('main', 'two')
  a.store.fork('main', 'partial', 1)
  b.store.fork('main', 'full')
  await a.add('partial', 'custom')
  assert.deepEqual(
    b.store.export('partial').map((t) => t.prompt),
    ['one', 'custom'],
  )
  assert.deepEqual(a.store.export('main'), a.store.export('full'))
  assert.throws(() => a.store.fork('main', 'full'), /exists/)
  assert.throws(() => b.store.fork('absent', 'empty'), /missing|unknown|not found/i)
  for (const revision of [0, -1, 1.5, 3])
    assert.throws(() => a.store.fork('main', 'bad', revision), /revision/i)
  assert.deepEqual(
    b.store.list(),
    ['full', 'main', 'partial'].map((name) => ({ name, turns: 2 })),
  )
})

test('temporary sessions cannot shadow persistent sessions after a hot plugin reload', async (t) => {
  const ctx = await boot([database()])
  t.after(ctx.fiber.dispose)
  async function mount(temporary: boolean) {
    const mounted = ctx.use(sessionStore(temporary))
    await mounted
    return () => mounted.dispose()
  }
  const persistent = await mount(false)
  await ctx.sessions.turn('same', 'durable', async () => ({ answer: 'saved' }))
  await persistent()
  const temp = await mount(true)
  assert.deepEqual(ctx.sessions.list(), [])
  await ctx.sessions.turn('same', 'secret', async () => ({ answer: 'transient' }))
  ctx.sessions.fork('same', 'private')
  await temp()
  await mount(false)
  assert.deepEqual(ctx.sessions.list(), [{ name: 'same', turns: 1 }])
  assert.equal(ctx.sessions.export('same')[0]?.prompt, 'durable')
})

test('cancelled and disposed turns never persist a late callback result', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'aicode-shutdown-'))
  const path = join(dir.path, 'state.db')
  const ctx = await boot([database(path), sessionStore()])
  const cancel = new AbortController()
  const late = Promise.withResolvers<{ answer: string }>()
  const running = ctx.sessions.turn('work', 'cancel', () => late.promise, cancel.signal)
  cancel.abort()
  late.resolve({ answer: 'too late' })
  await assert.rejects(running, { name: 'AbortError' })
  const end = Promise.withResolvers<{ answer: string }>()
  const finishing = ctx.sessions.turn('work', 'shutdown', () => end.promise)
  await ctx.fiber.dispose()
  end.resolve({ answer: 'also too late' })
  await assert.rejects(finishing, { name: 'AbortError' })
  await using fresh = await open(path)
  assert.deepEqual(fresh.store.list(), [])
})

test('a cross-connection fork wins over a stale in-flight first turn without mixing histories', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'aicode-race-'))
  const path = join(dir.path, 'state.db')
  await using a = await open(path)
  await using b = await open(path)
  await a.add('main', 'stable')
  const blocked = Promise.withResolvers<{ answer: string }>()
  const turn = a.store.turn('next', 'late', () => blocked.promise)
  assert.throws(() => a.store.fork('main', 'next'), /busy/)
  b.store.fork('main', 'next')
  blocked.resolve({ answer: 'stale' })
  await assert.rejects(turn, /changed/)
  assert.deepEqual(a.store.export('next'), a.store.export('main'))
})
