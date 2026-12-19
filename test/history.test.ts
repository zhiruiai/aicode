import assert from 'node:assert/strict'
import {
  link,
  mkdtempDisposable,
  readFile,
  rename,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { boot } from '../src/core/index.ts'
import { history } from '../src/plugins/history.ts'
import { database } from '../src/plugins/state.ts'
import { workspaceTools } from '../src/plugins/workspace/index.ts'

const temporary = () => mkdtempDisposable(join(tmpdir(), 'aicode-history-'))
const path = 'notes.txt'

async function open(root: string, db: string, interrupt = false) {
  const ctx = await boot([database(db), history(root)])
  const tools = workspaceTools(
    root,
    interrupt
      ? {
          begin(change) {
            const finish = ctx.history.begin(change)
            return () => finish('pending')
          },
        }
      : ctx.history,
  )
  return {
    db: ctx.db,
    history: ctx.history,
    run(name: string, args: object) {
      const tool = tools.find((t) => t.name === name)
      assert.ok(tool)
      return tool.execute({ path, ...args }, { signal: new AbortController().signal })
    },
    [Symbol.asyncDispose]: async () => {
      await ctx.fiber.dispose()
    },
  }
}

test('undo across restarts restores one mutation at a time, without listing source text', async () => {
  await using root = await temporary()
  await using storage = await temporary()
  const db = join(storage.path, 'journal.db')
  const target = join(root.path, path)
  {
    await using app = await open(root.path, db)
    await app.run('write', { content: '\uFEFFprivate\r\n' })
    await app.run('edit', { old: 'private', new: 'secret' })
  }
  await using app = await open(root.path, db)
  assert.deepEqual(app.history.list(), [
    { id: 2, path, kind: 'edit', status: 'applied' },
    { id: 1, path, kind: 'create', status: 'applied' },
  ])
  assert.deepEqual(app.history.list(1), app.history.list().slice(0, 1))
  await assert.rejects(app.history.undo(1), /History changed/)
  assert.equal(app.history.list(1, 'applied')[0]?.id, 2)
  await app.history.undo(2)
  assert.equal(app.history.list(1, 'applied')[0]?.id, 1)
  assert.equal(await readFile(target, 'utf8'), '\uFEFFprivate\r\n')
  await app.history.undo()
  await assert.rejects(readFile(target), { code: 'ENOENT' })
  assert.deepEqual(
    app.history.list().map((change) => change.status),
    ['undone', 'undone'],
  )
})

test('recovery matches disk to the durable intent after interrupted publication', async () => {
  await using root = await temporary()
  await using storage = await temporary()
  const db = join(storage.path, 'journal.db')
  const target = join(root.path, path)
  await writeFile(target, 'one')
  {
    await using app = await open(root.path, db, true)
    await app.run('edit', { old: 'one', new: 'two' })
    assert.equal(app.history.list()[0]?.status, 'pending')
  }
  await using app = await open(root.path, db)
  await assert.rejects(app.history.undo(), /recover/)
  await app.history.recover()
  assert.equal(app.history.list()[0]?.status, 'applied')
  assert.match(await app.history.recover(), /Nothing/)
  await app.history.undo()
  assert.equal(await readFile(target, 'utf8'), 'one')
})

test('recovery never overwrites a divergent user edit', async () => {
  await using root = await temporary()
  await using app = await open(root.path, ':memory:', true)
  await app.run('write', { content: 'agent' })
  const target = join(root.path, path)
  await writeFile(target, 'user')
  await assert.rejects(app.history.recover(), /diverged/)
  assert.equal(await readFile(target, 'utf8'), 'user')
  assert.equal(app.history.list()[0]?.status, 'pending')
})

test('failed publication creates no undo entry', async () => {
  await using root = await temporary()
  await using app = await open(root.path, ':memory:')
  await writeFile(join(root.path, path), 'user')
  await assert.rejects(app.run('write', { content: 'agent' }))
  assert.deepEqual(app.history.list(), [])
  assert.match(await app.history.undo(), /Nothing/)
  assert.equal(await readFile(join(root.path, path), 'utf8'), 'user')
})

test('recovery finishes an undo interrupted after restoring the file', async () => {
  await using root = await temporary()
  await using storage = await temporary()
  const db = join(storage.path, 'journal.db')
  const target = join(root.path, path)
  {
    await using app = await open(root.path, db)
    await app.run('write', { content: 'initial' })
    await app.run('edit', { old: 'initial', new: 'edited' })
    app.db.exec(`CREATE TEMP TRIGGER interrupt BEFORE UPDATE OF status ON snapshots
      WHEN NEW.status='undone' BEGIN SELECT RAISE(ABORT,'lost acknowledgement'); END;`)
    await assert.rejects(app.history.undo(), /lost acknowledgement/)
  }
  await using app = await open(root.path, db)
  assert.equal(await readFile(target, 'utf8'), 'initial')
  await app.history.recover()
  assert.equal(app.history.list()[0]?.status, 'undone')
  await app.history.undo()
  await assert.rejects(readFile(target), { code: 'ENOENT' })
})

test('concurrent recovery attempts cannot both claim an interrupted entry', async () => {
  await using root = await temporary()
  await using app = await open(root.path, ':memory:', true)
  await app.run('write', { content: 'agent' })
  await unlink(join(root.path, path))
  const attempts = await Promise.allSettled([app.history.recover(), app.history.recover()])
  assert.equal(attempts.filter((result) => result.status === 'fulfilled').length, 1)
  assert.equal(app.history.list()[0]?.status, 'cancelled')
})

test('undo rejects external changes, hardlinks and same-content replacement files', async () => {
  await using root = await temporary()
  await using app = await open(root.path, ':memory:')
  const target = join(root.path, path)
  const other = join(root.path, 'other.txt')
  await app.run('write', { content: 'agent' })
  await link(target, other)
  await assert.rejects(app.history.undo(), /Hard links/)
  await unlink(other)
  await writeFile(target, 'user')
  await assert.rejects(app.history.undo(), /changed/)
  assert.equal(await readFile(target, 'utf8'), 'user')
  await writeFile(other, 'agent')
  await rename(other, target)
  await assert.rejects(app.history.undo(), /changed/)
  assert.equal(await readFile(target, 'utf8'), 'agent')
})

test('journal scopes workspaces in a shared database and serializes competing undo calls', async () => {
  await using root = await temporary()
  await using other = await temporary()
  await using storage = await temporary()
  const db = join(storage.path, 'journal.db')
  await using first = await open(root.path, db)
  await using second = await open(root.path, db)
  await using separate = await open(other.path, db)
  await first.run('write', { content: 'one' })
  await first.run('edit', { old: 'one', new: 'two' })
  assert.deepEqual(separate.history.list(), [])
  const results = await Promise.allSettled([first.history.undo(), second.history.undo()])
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1)
  assert.equal(await readFile(join(root.path, path), 'utf8'), 'one')
})

test('undo refuses to traverse a workspace replaced by a junction', async () => {
  await using root = await temporary()
  await using storage = await temporary()
  const moved = join(storage.path, 'moved')
  await using app = await open(root.path, ':memory:')
  await app.run('write', { content: 'text' })
  await rename(root.path, moved)
  await symlink(moved, root.path, 'junction')
  await assert.rejects(app.history.undo(), /Links/)
  assert.equal(await readFile(join(moved, path), 'utf8'), 'text')
})
