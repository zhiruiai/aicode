import assert from 'node:assert/strict'
import { mkdtempDisposable } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { boot } from '../src/core/index.ts'
import { database, sessionStore } from '../src/plugins/state.ts'

async function open(path = ':memory:') {
  const ctx = await boot([database(path), sessionStore()])
  const store = ctx.sessions
  return {
    store,
    add: (name: string, text: string) => store.turn(name, text, async () => ({ answer: 'ok' })),
    [Symbol.asyncDispose]: async () => {
      await ctx.fiber.dispose()
    },
  }
}

test('a revision branch and an edited prompt have independent durable histories', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'aicode-lineage-'))
  const path = join(dir.path, 'state.db')
  await using a = await open(path)
  await a.add('main', 'first')
  await a.add('main', 'second')
  a.store.fork('main', 'other', 1)
  await a.store.turn(
    'other',
    'draft',
    async () => ({ answer: 'new answer' }),
    undefined,
    () => 'corrected',
  )
  await using b = await open(path)
  assert.deepEqual(b.store.range('other', 1, 10), [{ prompt: 'corrected', answer: 'new answer' }])
  assert.deepEqual(b.store.tree('other'), [
    { name: 'main', turns: 2 },
    { name: 'other', turns: 2, parent: 'main', revision: 1 },
  ])
  assert.equal(b.store.history('main')[1]?.prompt, 'second')
  assert.throws(() => b.store.range('other', -1, 1))
  assert.throws(() => b.store.range('other', 0, 257))
})

test('renames preserve descendants and summaries and reject stale in-flight appends', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'aicode-rename-'))
  const path = join(dir.path, 'db')
  await using a = await open(path)
  await using b = await open(path)
  await a.add('main', 'original')
  a.store.saveSummary('main', 1, 0, 'progress')
  a.store.fork('main', 'child', 1, 'before')
  assert.deepEqual(a.store.history('child'), [])
  assert.equal(a.store.summary('child'), undefined)
  const wait = Promise.withResolvers<{ answer: string }>()
  const running = a.store.turn('main', 'next', () => wait.promise)
  assert.throws(() => a.store.rename('main', 'busy'), /busy/)
  assert.throws(() => b.store.rename('main', 'child'), /exists/)
  b.store.rename('main', 'root')
  await b.add('main', 'unrelated')
  wait.resolve({ answer: 'stale' })
  await assert.rejects(running, /changed/)
  assert.equal(a.store.revision('main'), 1)
  assert.equal(a.store.summary('main'), undefined)
  assert.equal(a.store.summary('root')?.text, 'progress')
  assert.deepEqual(b.store.tree('child'), [
    { name: 'root', turns: 1 },
    { name: 'child', turns: 0, parent: 'root', revision: 0 },
  ])
  await a.add('child', 'new starting point')
  assert.deepEqual(b.store.history('child'), [{ prompt: 'new starting point', answer: 'ok' }])
})

test('an rc.3 store upgrades in place, including new sessions from a second older client', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'aicode-old-'))
  const path = join(dir.path, 'state.db')
  using old = new DatabaseSync(path)
  old.exec(`CREATE TABLE exchanges(
    session TEXT NOT NULL, revision INTEGER NOT NULL, prompt TEXT NOT NULL, answer TEXT NOT NULL,
    PRIMARY KEY(session,revision)) STRICT;`)
  const write = old.prepare(
    'INSERT INTO exchanges(session,revision,prompt,answer) VALUES (?,1,?,?) ON CONFLICT DO NOTHING',
  )
  write.run('old', 'question', 'answer')
  await using a = await open(path)
  assert.deepEqual(a.store.tree('old'), [{ name: 'old', turns: 1 }])
  assert.deepEqual(a.store.export('old'), [{ prompt: 'question', answer: 'answer' }])
  write.run('later', 'question2', 'answer2')
  assert.equal(a.store.has('later'), true)
  await a.add('old', 'new question')
  a.store.fork('old', 'from old', 1)
  assert.deepEqual(a.store.history('from old'), [{ prompt: 'question', answer: 'answer' }])
})

test('a stable identity follows a rename but is never reused by a new session with the old name', async () => {
  await using a = await open()
  assert.equal(a.store.identity('main'), undefined)
  await a.add('main', 'old')
  const identity = a.store.identity('main')
  assert.equal(typeof identity, 'number')
  a.store.rename('main', 'moved')
  await a.add('main', 'replacement')
  assert.equal(a.store.identity('moved'), identity)
  assert.notEqual(a.store.identity('main'), identity)
})
