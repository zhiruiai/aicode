import assert from 'node:assert/strict'
import {
  link,
  mkdir,
  mkdtempDisposable,
  realpath,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { boot } from '../src/core/index.ts'
import { codeIntelligence } from '../src/plugins/code/index.ts'
import { project } from '../src/plugins/code/project.ts'
import { permissions, toolkit } from '../src/plugins/tools.ts'

const temporary = () => mkdtempDisposable(join(tmpdir(), 'aicode-navigation-'))

async function fixture(root: string) {
  const app = await boot([permissions(), toolkit(), codeIntelligence(root)])
  async function batch(...args: object[]) {
    return app.tools.batch(
      args.map((arg, index) => ({
        name: 'code',
        id: String(index),
        arguments: JSON.stringify(arg),
      })),
      new AbortController().signal,
    )
  }
  async function code(op: string, args: object = {}) {
    const [result] = await batch({ op, ...args })
    if (!result?.ok) throw Error(result?.content)
    return result.content
  }
  return { code, batch, [Symbol.asyncDispose]: app.fiber.dispose }
}

async function modules(root: string) {
  await mkdir(join(root, 'nested'))
  const save = (name: string, text: string) => writeFile(join(root, 'nested', name + '.ts'), text)
  await save('math', 'export function twice(x:number) { return 2*x }')
  await save('api', "export { twice as double } from './math.js'")
  await save(
    'entry',
    "import {double as calculate} from './api.js'\nexport function run() { return calculate(42) }",
  )
  await save(
    'other',
    'export function twice() { return 2 }\nexport function unconnected() { return twice() }',
  )
  return save
}
const math = { path: 'nested/math.ts', line: 1, column: 17 }
const entry = { path: 'nested/entry.ts', line: 2, column: 17 }

test('large-project focus handles concurrent paths, global retrieval and imports beyond the semantic cap', async () => {
  await using dir = await temporary()
  await Promise.all(
    Array.from({ length: 280 }, (_, i) =>
      writeFile(join(dir.path, 'a' + i + '.ts'), 'export const noisy' + i + ' = 0'),
    ),
  )
  await modules(dir.path)
  await using app = await fixture(dir.path)
  const results = await app.batch(
    { op: 'definition', ...entry, column: 33 },
    { op: 'references', ...math },
    { op: 'retrieve', query: 'unconnected', limit: 1 },
    { op: 'symbols', query: 'twice', limit: 1 },
  )
  for (const row of results) {
    assert.equal(row.ok, true, row.content)
    assert.match(row.content, /\[partial index\]/)
  }
  assert.match(results[0]!.content, /nested\/math\.ts:1:17/)
  assert.match(results[1]!.content, /nested\/entry\.ts:2:/)
  assert.doesNotMatch(results[1]!.content, /other\.ts/)
  assert.match(results[2]!.content, /nested\/other\.ts:2.*unconnected/)
  assert.match(results[3]!.content, /function twice/)
  assert.match(await app.code('graph', { path: entry.path }), /entry\.ts -> nested\/api\.ts/)
})

test('incoming and outgoing calls follow aliased re-exports without matching unrelated names', async () => {
  await using dir = await temporary()
  const save = await modules(dir.path)
  await save('gateway', "import {run} from './entry.js'\nexport function start() { return run() }")
  await using app = await fixture(dir.path)
  const callers = await app.code('callers', math)
  assert.match(callers, /nested\/entry\.ts:2:17 .*run.*2:32/)
  assert.match(await app.code('callers', entry), /nested\/gateway\.ts:2:17 .*start/)
  assert.doesNotMatch(callers, /other|unconnected/)
  assert.match(await app.code('callees', entry), /nested\/math\.ts:1:17.*twice/)
  assert.match(await app.code('callers', { ...entry, column: 33 }), /entry\.ts:2:.*run/)
  await save('api', "export { twice as double } from './other.js'")
  assert.equal(await app.code('callers', math), '(none)')
  assert.match(await app.code('callees', entry), /other\.ts:1:17/)
  await assert.rejects(app.code('callers', { path: math.path }), /line/)
})

test('impact walks local dependencies once per module, flags truncation and invalidates cycles on edits', async () => {
  await using dir = await temporary()
  const save = await modules(dir.path)
  await save('math', "import './entry.js'\nexport function twice(x:number) { return 2*x }")
  await using app = await fixture(dir.path)
  const scope = { path: math.path }
  const impact = await app.code('impact', scope)
  assert.match(impact, /1 .*api\.ts -> nested\/math\.ts/)
  assert.match(impact, /2 .*entry\.ts -> nested\/api\.ts/)
  assert.equal(impact.split('\n').length, 2)
  assert.match(await app.code('impact', { ...scope, limit: 1 }), /\[truncated\]/)
  await save('api', "export { twice as double } from './other.js'")
  assert.equal(await app.code('impact', scope), '(none)')
  await save('extra', "import './math.js'")
  assert.match(await app.code('impact', scope), /extra\.ts/)
  await unlink(join(dir.path, 'nested', 'extra.ts'))
  assert.equal(await app.code('impact', scope), '(none)')
  await assert.rejects(app.code('impact'), /path/)
})

test('focused lookup cannot expose ignored trees, hard links, large files or symlink targets', async () => {
  await using root = await temporary()
  await using external = await temporary()
  const file = join(external.path, 'secret.ts')
  await writeFile(file, 'export function secretOutside(){}')
  await link(file, join(root.path, 'linked.ts'))
  await symlink(external.path, join(root.path, 'junction'), 'junction')
  for (const directory of ['node_modules', '.aicode', 'dist']) {
    await mkdir(join(root.path, directory))
    await writeFile(join(root.path, directory, 'secret.ts'), 'export const secretOutside = 1')
  }
  await writeFile(join(root.path, 'huge.ts'), 'x'.repeat(1024 * 1024 + 1))
  await using app = await fixture(root.path)
  for (const path of [
    'linked.ts',
    'junction/secret.ts',
    'node_modules/secret.ts',
    '.aicode/secret.ts',
    'dist/secret.ts',
    'huge.ts',
  ]) {
    await assert.rejects(app.code('symbols', { path }))
  }
  const data = await app.code('retrieve', { query: 'secretOutside' })
  assert.match(data, /partial index/)
  assert.doesNotMatch(data, /secretOutside/)
})

test('one-hit retrieval favors exact definitions over hundreds of comments with the same words', async () => {
  await using dir = await temporary()
  await Promise.all(
    Array.from({ length: 260 }, (_, i) =>
      writeFile(join(dir.path, 'hint' + i + '.ts'), '// buildResultCache\nexport {}'),
    ),
  )
  await mkdir(join(dir.path, 'nested'))
  await writeFile(
    join(dir.path, 'nested', 'store.ts'),
    'export function buildResultCache() { return new Map() }',
  )
  await using app = await fixture(dir.path)
  const best = { query: 'buildResultCache', limit: 1 }
  assert.match(
    await app.code('retrieve', best),
    /^nested\/store\.ts:1 export function buildResultCache/,
  )
  assert.match(await app.code('symbols', best), /^nested\/store\.ts:1:17 function buildResultCache/)
})

test('impact marks a bounded import scan and removes the warning when the dense module changes', async () => {
  await using dir = await temporary()
  const save = await modules(dir.path)
  await save('other', "import './missing.js'\n".repeat(513) + "import './math.js'")
  await using app = await fixture(dir.path)
  const focus = { path: math.path }
  assert.match(await app.code('impact', focus), /partial index/)
  await save('other', "import './math.js'")
  const after = await app.code('impact', focus)
  assert.match(after, /other\.ts -> nested\/math\.ts/)
  assert.doesNotMatch(after, /partial index/)
})

test('probe helpers compare exact types without shifting locations or shadowing local and imported names', async () => {
  await using dir = await temporary()
  await writeFile(
    join(dir.path, 'domain.ts'),
    [
      'export type Wrap<T> = T extends string ? { readonly value:T } : never',
      'export type AICodeEqual<A,B> = false',
      'export function accept(n:1|2) {return n}',
    ].join('\n'),
  )
  await using app = await fixture(dir.path)
  const probe = (source: string) => app.code('probe', { source })
  const header = "import {Wrap,accept} from './domain.js'\n"
  const valid = 'type Exact = AICodeExpect<AICodeEqual<Wrap<"x"|0>,{readonly value:"x"}>>'
  assert.match(await probe(header + valid + '\n// @ts-expect-error\naccept(3)'), /probe passed/)
  assert.match(await probe(header + valid.replace('readonly ', '')), /probe\.ts:2:\d+ TS2344/)
  assert.match(
    await probe(header + valid + '\n// @ts-expect-error\naccept(2)'),
    /probe\.ts:3:\d+ TS2578/,
  )
  assert.match(
    await probe('type AICodeEqual<A,B> = true\ntype X=AICodeExpect<AICodeEqual<1,2>>'),
    /probe passed/,
  )
  assert.match(
    await probe(
      "import type { AICodeEqual } from './domain.js'\ntype X=AICodeExpect<AICodeEqual<1,1>>",
    ),
    /TS2344/,
  )
  assert.match(await probe('type X=AICodeExpect<AICodeEqual<any,unknown>>'), /TS2344/)
  assert.match(
    await probe("type Label = 'AICodeExpect'\ndeclare global {interface Custom {}}"),
    /TS2669/,
  )
  assert.equal(await app.code('symbols', { query: 'AICodeExpect' }), '(none)')
  assert.equal(await app.code('diagnostics'), '(none)')
})

test('unchanged focus reuses the TS program while same-size edits replace only changed snapshots', async () => {
  await using dir = await temporary()
  const save = await modules(dir.path)
  const { default: ts } = await import('typescript')
  const p = project(ts, await realpath(dir.path))
  const signal = new AbortController().signal
  try {
    const file = await p.sourceName(math.path, signal)
    const api = await p.sourceName('nested/api.ts', signal)
    if (process.platform === 'win32')
      assert.equal(await p.sourceName('NESTED/MATH.TS', signal), file)
    const first = p.focus(signal, { file })
    assert.equal(p.focus(signal, { file }), first)
    await first
    const program = p.service.getProgram()
    const snapshots = new Map(p.files)
    await p.focus(signal, { file })
    assert.ok(p.service.getProgram() === program)
    await save('api', "export { twice as triple } from './math.js'")
    await p.focus(signal, { file })
    for (const [name, previous] of snapshots)
      assert.equal(p.files.get(name) === previous, name !== api)
    assert.notEqual(
      p.service.getProgram()?.getSourceFile(api)?.text,
      program?.getSourceFile(api)?.text,
    )
    const cancelled = AbortSignal.abort()
    await assert.rejects(p.focus(cancelled, { file }), { name: 'AbortError' })
    await p.focus(signal, { file })
    assert.equal(p.partial, false)
  } finally {
    p.service.dispose()
  }
})
