import assert from 'node:assert/strict'
import {
  link,
  mkdir,
  mkdtempDisposable,
  readdir,
  readFile,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { workspaceTools } from '../src/plugins/workspace/index.ts'

const temporary = () => mkdtempDisposable(join(tmpdir(), 'aicode-'))

function workspace(root: string) {
  const tools = workspaceTools(root)
  return (name: string, args: object, signal = new AbortController().signal) => {
    const tool = tools.find((entry) => entry.name === name)
    assert.ok(tool, `Missing tool ${name}`)
    return tool.execute(args, { signal })
  }
}

test('read returns selected numbered lines and an edit version', async () => {
  await using root = await temporary()
  await writeFile(join(root.path, 'app.ts'), 'a\r\nb\r\nc\r\n')
  const run = workspace(root.path)
  const excerpt = await run('read', { path: './app.ts', start: 2, limit: 1 })
  assert.match(excerpt, /version [a-f0-9]+/)
  assert.match(excerpt, /2: b/)
  assert.doesNotMatch(excerpt, /1: a|3: c/)
  assert.equal(await readFile(join(root.path, 'app.ts'), 'utf8'), 'a\r\nb\r\nc\r\n')
})

test('read and search number the final unterminated line after a long run of empty lines', async () => {
  await using root = await temporary()
  const path = 'sparse.txt'
  await writeFile(join(root.path, path), '\n'.repeat(100000) + 'prefix'.repeat(100) + 'needle')
  const run = workspace(root.path)
  assert.match(await run('read', { path, start: 100001 }), /100001: prefix/)
  const hit = await run('search', { query: 'needle' })
  assert.match(hit, /sparse.txt:100001: ….*needle$/)
  assert.ok(hit.length < 200)
})

test('write creates missing parents and exactly one of two simultaneous creates succeeds', async () => {
  await using root = await temporary()
  const run = workspace(root.path)
  const path = 'src/nested/lib.ts'
  const results = await Promise.allSettled(
    ['one', 'two'].map((content) => run('write', { path, content })),
  )
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1)
  assert.equal(
    await readFile(join(root.path, path), 'utf8'),
    results[0]?.status === 'fulfilled' ? 'one' : 'two',
  )
})

test('edit handles CRLF, BOM and literal replacement, rejecting ambiguous or stale hunks', async () => {
  await using root = await temporary()
  const path = 'lib.ts'
  const file = join(root.path, path)
  await writeFile(file, '\uFEFFconst aaa = 1\r\nreturn aaa\r\n')
  const run = workspace(root.path)
  const version = (await run('read', { path })).match(/version (\w+)/)?.[1]
  assert.ok(version)
  await assert.rejects(run('edit', { path, old: 'aa', new: 'xyz' }), /unique/)
  await assert.rejects(run('edit', { path, old: 'missing', new: 'xyz' }), /not found/)
  await run('edit', { path, old: '1\nreturn', new: '2\n// $&\nreturn', version })
  await assert.rejects(run('edit', { path, old: 'return', new: 'throw', version }), /stale/i)
  assert.equal(await readFile(file, 'utf8'), '\uFEFFconst aaa = 2\r\n// $&\r\nreturn aaa\r\n')
})

test('all workspace paths reject traversal, links, protected names and device paths', async () => {
  await using root = await temporary()
  await using outside = await temporary()
  const run = workspace(root.path)
  const secret = join(outside.path, 'outside.txt')
  await writeFile(secret, 'secret')
  await link(secret, join(root.path, 'hardlink'))
  await symlink(outside.path, join(root.path, 'escape'), 'junction')
  await assert.rejects(run('read', { path: 'hardlink' }), /Hard links/)
  await assert.rejects(run('read', { path: 'escape/outside.txt' }), /Links/)
  await assert.rejects(
    run('edit', { path: 'escape/outside.txt', old: 'secret', new: 'x' }),
    /Links/,
  )
  await assert.rejects(run('write', { path: 'escape/folder/file', content: 'x' }), /Links/)
  for (const path of [
    '..\\x',
    'a/../../x',
    'x:stream',
    'CON',
    'D:\\x',
    '.git/config',
    '.env.local',
    '.AICODE/x',
    'node_modules/x',
    '.',
  ]) {
    await assert.rejects(run('write', { path, content: 'x' }), /invalid|relative/)
  }
  assert.equal(await readFile(secret, 'utf8'), 'secret')
  assert.deepEqual(await readdir(outside.path), ['outside.txt'])
})

test('list and search stay scoped, report limits, and skip secret and non-text content', async () => {
  await using root = await temporary()
  const run = workspace(root.path)
  const src = join(root.path, 'src')
  await mkdir(src)
  await writeFile(join(root.path, 'parent'), 'a.c')
  await writeFile(join(src, '.env.prod'), 'a.c')
  await writeFile(join(src, 'binary'), 'a.c\0')
  await writeFile(join(src, 'big'), 'a.c' + 'x'.repeat(1024 * 1024))
  await writeFile(join(src, 'test.ts'), 'abc\na.c\na.c')
  const listing = await run('list', { path: 'src' })
  assert.match(listing, /src\/test.ts/)
  assert.doesNotMatch(listing, /parent|env/)
  const hits = await run('search', { path: 'src', query: 'a.c' })
  assert.match(hits, /src\/test.ts:2: a.c\nsrc\/test.ts:3: a.c/)
  assert.doesNotMatch(hits, /:1:|binary|big|parent|env/)
  const limited = await run('search', { path: 'src/test.ts', query: 'a.c', limit: 1 })
  assert.match(limited, /truncated/i)
  assert.doesNotMatch(limited, /:3:/)
  await assert.rejects(run('read', { path: 'src/big' }), /1 MiB/)
  await assert.rejects(run('read', { path: 'src/binary' }), /Binary/)
  await assert.rejects(run('search', { query: 'x' }, AbortSignal.abort()), /aborted/i)
})

test('invalid content leaves no new directory or file behind', async () => {
  await using root = await temporary()
  const run = workspace(root.path)
  await assert.rejects(run('write', { path: 'missing/nested/file', content: 'binary\0content' }))
  assert.deepEqual(await readdir(root.path), [])
})

test('full edit requires the current version and preserves BOM, CRLF and other writers', async () => {
  await using root = await temporary()
  const path = 'short.ts'
  const file = join(root.path, path)
  await writeFile(file, '\uFEFFold\r\n')
  const run = workspace(root.path)
  const version = (await run('read', { path })).match(/version (\w+)/)?.[1]
  assert.ok(version)
  await assert.rejects(run('edit', { path, whole: true, new: 'abc' }), /version/i)
  await run('edit', { path, whole: true, version, new: 'export {}\n' })
  await assert.rejects(run('edit', { path, whole: true, version, new: 'lost' }), /stale/i)
  assert.equal(await readFile(file, 'utf8'), '\uFEFFexport {}\r\n')
})
