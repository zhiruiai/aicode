import assert from 'node:assert/strict'
import {
  mkdir,
  mkdtempDisposable,
  readdir,
  readFile,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { boot } from '../src/core/index.ts'
import { codeIntelligence } from '../src/plugins/code/index.ts'
import { permissions, toolkit } from '../src/plugins/tools.ts'

const temporary = () => mkdtempDisposable(join(tmpdir(), 'aicode-code-'))

async function fixture(root: string) {
  const app = await boot([permissions(), toolkit(), codeIntelligence(root)])
  async function code(op: string, args: object = {}) {
    const [result] = await app.tools.batch(
      [{ id: '1', name: 'code', arguments: JSON.stringify({ op, ...args }) }],
      new AbortController().signal,
    )
    if (!result?.ok) throw new Error(result?.content)
    return result.content
  }
  return { code, [Symbol.asyncDispose]: app.fiber.dispose }
}

test('TypeScript navigation tracks imports, references and type changes', async () => {
  await using dir = await temporary()
  const source = join(dir.path, 'math.ts')
  await writeFile(source, 'export function twice(n: number) { return n * 2 }')
  await writeFile(
    join(dir.path, 'app.ts'),
    "import { twice } from './math.js'\nexport const answer = twice(21)",
  )
  await using app = await fixture(dir.path)
  const position = { path: 'app.ts', line: 2, column: 24 }
  assert.match(await app.code('definition', position), /math\.ts:1:17/)
  const refs = await app.code('references', { path: 'math.ts', line: 1, column: 18 })
  assert.match(refs, /app\.ts:2:23/)
  assert.match(await app.code('symbols', { query: 'twice' }), /math\.ts:1:17 function twice/)
  assert.equal(await app.code('diagnostics'), '(none)')
  await writeFile(source, 'export function twice(n: string) { return n + n }')
  assert.match(await app.code('diagnostics', { path: 'app.ts' }), /app\.ts:2:.*TS2345/)
  await unlink(source)
  assert.match(await app.code('diagnostics', { path: 'app.ts' }), /TS2307/)
  await writeFile(source, 'export const twice = (n:number)=>n*2')
  assert.equal(await app.code('diagnostics', { path: 'app.ts' }), '(none)')
})

test('dependency edges resolve workspace imports and leave external imports opaque', async () => {
  await using dir = await temporary()
  await using outside = await temporary()
  await writeFile(join(dir.path, 'helpers.js'), 'export const escapeHtml = v => v')
  await writeFile(join(outside.path, 'secret.ts'), 'export const sensitiveOutsideName = 1')
  await symlink(outside.path, join(dir.path, 'escape'), 'junction')
  await writeFile(
    join(dir.path, 'app.ts'),
    "import './helpers.js'\nimport 'uninstalled'\nimport './escape/secret'",
  )
  await using app = await fixture(dir.path)
  const graph = await app.code('graph', { path: 'app.ts' })
  assert.match(graph, /app.ts -> helpers.js/)
  assert.match(graph, /uninstalled/)
  assert.doesNotMatch(graph, /-> escape\/secret.ts/)
  assert.equal(await app.code('symbols', { query: 'sensitiveOutsideName' }), '(none)')
  await assert.rejects(app.code('diagnostics', { path: 'escape/secret.ts' }), /Links/)
  await assert.rejects(app.code('symbols', { path: '../x.ts' }), /invalid/)
})

test('retrieve ranks symbol definitions above comments and returns only current snippets', async () => {
  await using dir = await temporary()
  const file = join(dir.path, 'cache.js')
  await writeFile(join(dir.path, 'a.ts'), '// recycle cache\nconst cache = {}')
  await writeFile(file, 'export function recycleCache() {\n  return new Map()\n}')
  await using app = await fixture(dir.path)
  const first = await app.code('retrieve', { query: 'recycle cache', limit: 1 })
  assert.match(first, /^cache\.js:1.*recycleCache/)
  assert.match(first, /return new Map/)
  assert.doesNotMatch(first, /a\.ts/)
  await writeFile(file, 'export const unrelated = true')
  assert.equal(await app.code('retrieve', { path: 'cache.js', query: 'recycle cache' }), '(none)')
  assert.match(await app.code('retrieve', { query: 'recycle' }), /a\.ts:1/)
})

test('compiled output does not duplicate source hits and large files report a partial index', async () => {
  await using dir = await temporary()
  await mkdir(join(dir.path, 'dist'))
  await writeFile(join(dir.path, 'price.ts'), 'export function price() { return 12 }')
  await writeFile(join(dir.path, 'dist', 'price.js'), 'export function price() { return 12 }')
  await writeFile(join(dir.path, 'large.ts'), 'x'.repeat(1024 * 1024 + 1))
  await using app = await fixture(dir.path)
  const hits = await app.code('symbols', { query: 'price' })
  assert.match(hits, /^price\.ts:1:17 function price/)
  assert.doesNotMatch(hits, /dist/)
  assert.match(hits, /partial index/)
})

test('a read-only TS probe checks boundary examples without execution, shadowing files or changing the index', async () => {
  await using dir = await temporary()
  const path = join(dir.path, 'probe.ts')
  const source = 'export function pick(n: 1 | 2) { return n }'
  await writeFile(path, source)
  await using app = await fixture(dir.path)
  const example = "import {pick} from './probe.js'\n"
  const run = (body: string) => app.code('probe', { source: example + body })
  assert.match(await run("pick(2)\nthrow Error('never run')"), /probe passed/)
  assert.match(await run('pick(3)'), /probe-1\.ts:2:6 TS2345/)
  assert.match(await run('// @ts-expect-error\npick(2)'), /TS2578/)
  assert.match(await run('const x = ;'), /TS1/)
  assert.match(await run('export type OnlyInProbe = number'), /probe passed/)
  assert.match(await run('const x: OnlyInProbe = 1'), /TS2304/)
  assert.equal(await app.code('symbols', { query: 'OnlyInProbe' }), '(none)')
  assert.equal(await app.code('diagnostics'), '(none)')
  assert.deepEqual(await readdir(dir.path), ['probe.ts'])
  assert.equal(await readFile(path, 'utf8'), source)
  await writeFile(path, source.replace('1 | 2', '1 | 2 | 3'))
  assert.match(await run('pick(3)'), /probe passed/)
})

test('probes reject unbounded or mixed inputs and never follow tsconfig, packages or external files', async () => {
  await using dir = await temporary()
  const root = join(dir.path, 'project')
  await mkdir(join(root, 'node_modules', 'foreign'), { recursive: true })
  await writeFile(join(dir.path, 'outside.ts'), 'export const value = 7')
  await writeFile(join(root, 'node_modules', 'foreign', 'index.d.ts'), 'export const value: 7')
  await writeFile(
    join(root, 'tsconfig.json'),
    JSON.stringify({ compilerOptions: { paths: { alias: ['../outside.ts'] } } }),
  )
  await using app = await fixture(root)
  for (const dependency of ['../outside', 'foreign', 'alias']) {
    const source = `import {value} from '${dependency}'\nconst n: string = value`
    assert.match(await app.code('probe', { source }), /TS2307/)
  }
  for (const args of [
    {},
    { source: ' ' },
    { source: 'x'.repeat(4097) },
    { source: 'export {}', path: 'probe.ts' },
  ])
    await assert.rejects(app.code('probe', args))
  await assert.rejects(app.code('diagnostics', { source: 'unknown' }))
  assert.match(
    await app.code('probe', { source: 'type A = Missing; type B = Missing;', limit: 1 }),
    /truncated/,
  )
})

test('probe query expands one named type without hiding diagnostics or mutating the workspace', async () => {
  await using dir = await temporary()
  await writeFile(
    join(dir.path, 'config.ts'),
    'export type Transform<M> = { [K in keyof M]: M[K] extends boolean ? "flag" : K }',
  )
  await using app = await fixture(dir.path)
  const source =
    "import type {Transform} from './config'\ntype View=Transform<{ ok:true, name:string }>"
  const inspect = (text: string, query = 'View') => app.code('probe', { source: text, query })
  const rendered = await inspect(source)
  assert.match(rendered, /View = .*ok: "flag".*name: "name"/)
  assert.match(await inspect(source + '\nconst n: number = "bad"'), /TS2322/)
  await assert.rejects(inspect(source, 'Missing'), /type alias/)
  assert.equal(await app.code('symbols', { query: 'View' }), '(none)')
  assert.deepEqual(await readdir(dir.path), ['config.ts'])
})
