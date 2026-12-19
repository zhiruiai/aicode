import assert from 'node:assert/strict'
import { mkdtempDisposable, readdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { boot } from '../src/core/index.ts'
import { history } from '../src/plugins/history.ts'
import { database } from '../src/plugins/state.ts'
import { permissions, register, toolkit } from '../src/plugins/tools.ts'
import { verification } from '../src/plugins/verification.ts'
import {
  type FileApproval,
  type FileChange,
  workspaceTools,
} from '../src/plugins/workspace/index.ts'

const temporary = () => mkdtempDisposable(join(tmpdir(), 'aicode-approval-'))
const write = { path: 'src/lib.ts', content: 'export const n = 2\n' }

async function fixture(root: string, approve: FileApproval) {
  const app = await boot([
    database(),
    history(root),
    permissions({ write: true }),
    toolkit(),
    register('files', (ctx) => workspaceTools(root, ctx.history, approve), 'history'),
    verification(root, [process.execPath, '-e', 'process.exitCode=0']),
  ])
  const checks: boolean[] = []
  app.on('verification/end', (ok) => {
    checks.push(ok)
  })
  async function run(name: string, args: object, signal = new AbortController().signal) {
    const [result] = await app.tools.batch(
      [{ name, id: '1', arguments: JSON.stringify(args) }],
      signal,
    )
    assert.ok(result)
    return result
  }
  return { app, checks, run, [Symbol.asyncDispose]: app.fiber.dispose }
}

test('a rejected create shows the pending file and leaves no folder, journal or verification', async () => {
  await using dir = await temporary()
  const reviews: FileChange[] = []
  await using f = await fixture(dir.path, async (change) => {
    reviews.push(change)
    return false
  })
  const result = await f.run('write', write)
  assert.equal(result.ok, false)
  assert.match(result.content, /denied/i)
  assert.equal(reviews[0]?.kind, 'create')
  assert.equal(reviews[0]?.path, write.path)
  assert.match(
    reviews[0]?.diff ?? '',
    /--- \/dev\/null\n\+\+\+ b\/src\/lib.ts\n@@ -0,0 \+1,1 @@\n\+export const n = 2/,
  )
  assert.deepEqual(await readdir(dir.path), [])
  assert.deepEqual(f.app.history.list(), [])
  assert.deepEqual(f.checks, [])
})

const patch = { path: 'app.ts', old: 'v1', new: 'v2' }

test('approved edits preview the exact hunk, preserve line endings, verify and support undo', async () => {
  await using dir = await temporary()
  const file = join(dir.path, patch.path)
  const initial = 'first\r\nconst version = "v1"\r\nlast'
  await writeFile(file, initial)
  const reviews: FileChange[] = []
  await using f = await fixture(dir.path, async (change) => {
    reviews.push(change)
    assert.equal(await readFile(file, 'utf8'), initial)
    return true
  })
  const result = await f.run('edit', patch)
  assert.equal(result.ok, true, result.content)
  assert.deepEqual(reviews, [
    {
      path: 'app.ts',
      kind: 'edit',
      diff: '--- a/app.ts\n+++ b/app.ts\n@@ -1,3 +1,3 @@\n first\\r\n-const version = "v1"\\r\n+const version = "v2"\\r\n last\n\\ No newline at end of file',
    },
  ])
  assert.deepEqual(f.checks, [true])
  assert.equal(await readFile(file, 'utf8'), initial.replace('v1', 'v2'))
  await f.app.history.undo()
  assert.equal(await readFile(file, 'utf8'), initial)
})

test('external changes during approval invalidate edits and cannot be overwritten by creates', async () => {
  await using dir = await temporary()
  const file = join(dir.path, patch.path)
  await writeFile(file, 'v1')
  await using f = await fixture(dir.path, async (change) => {
    await writeFile(join(dir.path, change.path), 'user edit')
    return true
  })
  const edit = await f.run('edit', patch)
  assert.match(edit.content, /changed/i)
  assert.equal(await readFile(file, 'utf8'), 'user edit')
  assert.equal((await f.run('write', { ...write, path: 'later.ts' })).ok, false)
  assert.equal(await readFile(join(dir.path, 'later.ts'), 'utf8'), 'user edit')
  assert.deepEqual(f.checks, [])
  assert.deepEqual(f.app.history.list(), [])
})

test('an aborted approval releases the batch immediately and ignores late acceptance', async () => {
  await using dir = await temporary()
  const controller = new AbortController()
  const started = Promise.withResolvers<void>()
  const decision = Promise.withResolvers<boolean>()
  await using f = await fixture(dir.path, async (_, signal) => {
    assert.equal(signal, controller.signal)
    started.resolve()
    return decision.promise
  })
  const result = f.run('write', write, controller.signal)
  await started.promise
  controller.abort(new Error('cancel review'))
  await assert.rejects(result, /cancel review/)
  decision.resolve(true)
  assert.equal((await f.run('list', {})).content, '(none)')
  assert.deepEqual(f.checks, [])
  assert.deepEqual(f.app.history.list(), [])
})

test('racing approvals for the same version cannot both publish', async () => {
  await using dir = await temporary()
  const file = join(dir.path, patch.path)
  await writeFile(file, 'v1')
  let count = 0
  const both = Promise.withResolvers<boolean>()
  const tool = workspaceTools(dir.path, undefined, async () => {
    if (++count === 2) both.resolve(true)
    return both.promise
  }).find((t) => t.name === 'edit')
  assert.ok(tool)
  const results = await Promise.allSettled(
    ['first', 'second'].map((value) =>
      tool.execute({ ...patch, new: value }, { signal: new AbortController().signal }),
    ),
  )
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1)
  assert.match(await readFile(file, 'utf8'), /^(first|second)$/)
  assert.deepEqual(await readdir(dir.path), [patch.path])
})

test('diff previews bound dense files, highlight long-line edits and escape terminal controls', async () => {
  await using dir = await temporary()
  const reviews: FileChange[] = []
  await using f = await fixture(dir.path, async (change) => {
    reviews.push(change)
    return false
  })
  const file = join(dir.path, patch.path)
  await writeFile(file, 'x'.repeat(10000) + 'v1' + 'x'.repeat(10000))
  await f.run('edit', patch)
  await f.run('write', { ...write, content: '\u001b[2J\n\u202e\n' + '\n'.repeat(100000) + 'tail' })
  assert.equal(reviews.length, 2)
  assert.match(reviews[0]?.diff ?? '', /v1[\s\S]*v2/)
  assert.match(reviews[1]?.diff ?? '', /truncated[\s\S]*tail/)
  for (const review of reviews) {
    assert.ok(!review.diff.includes('\u001b') && !review.diff.includes('\u202e'))
    assert.ok(review.diff.length < 20000)
  }
})
