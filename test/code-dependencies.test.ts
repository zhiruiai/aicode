import assert from 'node:assert/strict'
import { link, mkdir, mkdtempDisposable, realpath, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createHarness, type HarnessOptions } from '../src/preset.ts'
import { project } from '../src/plugins/code/project.ts'

const temporary = () => mkdtempDisposable(join(tmpdir(), 'aicode-dependencies-'))
const source = "import type {Value} from './pkg'\nexport const sample: Value = 1"
const call = (name: string, args: object) => ({ name, id: name, arguments: JSON.stringify(args) })

// Breadth-first discovery meets all unrelated files before reaching pkg/.
async function modules(root: string) {
  await Promise.all(
    Array.from({ length: 260 }, (_, i) => writeFile(join(root, 'noise' + i + '.ts'), 'export {}')),
  )
  const folder = join(root, 'pkg')
  await mkdir(join(folder, 'types'), { recursive: true })
  const save = (path: string, text: string) => writeFile(join(folder, path), text)
  await save('index.ts', "export type {Value} from './barrel.js'")
  await save('barrel.ts', "export type {Value} from './types'")
  await save('types/index.ts', "export type {Value} from '../left.js'\nimport '../barrel.js'")
  await save('left.ts', 'export type Value = string')
  await save('next.ts', 'export type Value = number')
  return save
}

async function fixture(root: string, options: Partial<HarnessOptions> = {}) {
  const app = await createHarness({
    root,
    write: true,
    code: true,
    model: {
      async complete() {
        return { content: 'done', calls: [] }
      },
    },
    ...options,
  })
  const signal = new AbortController().signal
  return {
    app,
    signal,
    async run(name: string, args: object) {
      const [response] = await app.tools.batch([call(name, args)], signal)
      assert.ok(response?.ok, response?.content)
      return response.content
    },
    [Symbol.asyncDispose]: app.fiber.dispose,
  }
}

test('a contract follows transitive re-exports beyond 256 files and stops a false completion', async () => {
  await using dir = await temporary()
  const save = await modules(dir.path)
  await writeFile(join(dir.path, 'accept.ts'), source)
  await using f = await fixture(dir.path, { contracts: ['accept.ts'] })
  await assert.rejects(f.app.agent.run('check'), /accept\.ts:2:\d+ TS2322/)
  await save('left.ts', 'export type Value = number')
  assert.equal((await f.app.agent.run('check')).answer, 'done')
})

test('probe roots keep cycles, directory imports, .js substitution and same-size barrel retargets current', async () => {
  await using dir = await temporary()
  const save = await modules(dir.path)
  await using f = await fixture(dir.path)
  const probe = () => f.run('code', { op: 'probe', source })
  assert.match(await probe(), /TS2322.*\[partial index\]/s)
  await save('types/index.ts', "export type {Value} from '../next.js'\nimport '../barrel.js'")
  assert.match(await probe(), /probe passed.*\[partial index\]/s)
  await save('next.ts', 'export type Value = boolean')
  assert.match(await probe(), /TS2322/)
  // A new file takes precedence over the previous directory index even when
  // the importing barrel's own version hasn't changed.
  await save('types.ts', 'export type Value = number')
  assert.match(await probe(), /probe passed/)
})

test('verification prioritizes the edited source and its dependencies with no explicit contract', async () => {
  await using dir = await temporary()
  const save = await modules(dir.path)
  await save(
    'consumer.ts',
    "import type {Value} from './index.js'\nexport const sample: Value = 'valid'",
  )
  await using f = await fixture(dir.path, { checkCode: true })
  const edit = (old: string, value: string) =>
    f.run('edit', { path: 'pkg/consumer.ts', old, new: value })
  assert.match(await edit("'valid'", '1'), /pkg\/consumer\.ts:2:\d+ TS2322/)
  assert.match(f.app.bail('agent/block', f.signal) ?? '', /TS2322/)
  assert.match(await edit('1', "'fixed'"), /No new errors/)
  assert.equal(f.app.bail('agent/block', f.signal), undefined)
})

test('dependency discovery retains the semantic caps, workspace exclusions and immutable snapshots', async () => {
  await using dir = await temporary()
  await using external = await temporary()
  const save = await modules(dir.path)
  const outside = join(external.path, 'hidden.ts')
  await writeFile(outside, 'export type Secret = 42')
  await symlink(external.path, join(dir.path, 'linked'), 'junction')
  await link(outside, join(dir.path, 'hard.ts'))
  for (const folder of ['node_modules', 'dist', '.aicode']) {
    await mkdir(join(dir.path, folder))
    await writeFile(join(dir.path, folder, 'hidden.ts'), 'export type Secret=42')
  }
  await writeFile(join(dir.path, 'huge.ts'), ' '.repeat(1024 * 1024 + 1))
  await save(
    'left.ts',
    [
      'export type Value = string',
      ...[
        'linked/hidden',
        'hard',
        'node_modules/hidden',
        '.aicode/hidden',
        'dist/hidden',
        'huge',
      ].map((path) => "import '../" + path + "'"),
      "import 'uninstalled'",
    ].join('\n'),
  )
  const { default: ts } = await import('typescript')
  const p = project(ts, await realpath(dir.path))
  const signal = new AbortController().signal
  try {
    const roots = p.probeImports(source)
    await p.refresh(signal, roots)
    assert.equal(p.partial, true)
    // Oversized files and hard links also consume a bounded inspection slot.
    assert.ok(p.files.size <= 256)
    const leaf = '/project/pkg/left.ts'
    assert.ok(p.files.has(leaf))
    assert.ok([...p.files.keys()].every((name) => /^\/project\/(?:noise\d+\.ts|pkg\/)/.test(name)))
    const prior = p.files.get(leaf)
    const program = p.service.getProgram()
    await p.refresh(signal, roots)
    assert.equal(p.files.get(leaf), prior)
    assert.ok(p.service.getProgram() === program)
    await assert.rejects(p.refresh(AbortSignal.abort(), roots), { name: 'AbortError' })
  } finally {
    p.service.dispose()
  }
})

test('an explicit import chain beyond the walk cap can use only guarded workspace files', async () => {
  await using dir = await temporary()
  await using external = await temporary()
  const folder = join(dir.path, 'pkg')
  await mkdir(folder)
  await writeFile(join(folder, 'index.ts'), "export type {Value} from './leaf.js'")
  await writeFile(
    join(folder, 'leaf.ts'),
    "export type Value = string\nimport '../junction/hidden'\nimport '../.aicode/hidden'",
  )
  await writeFile(join(external.path, 'hidden.ts'), 'export type Hidden=42')
  await symlink(external.path, join(dir.path, 'junction'), 'junction')
  await mkdir(join(dir.path, '.aicode'))
  await writeFile(join(dir.path, '.aicode', 'hidden.ts'), 'export type Secret=42')
  // Every root entry is visited before walk can descend into pkg/.
  for (let i = 0; i < 4096; i += 64)
    await Promise.all(
      Array.from({ length: 64 }, (_, n) => writeFile(join(dir.path, 'noise' + (i + n)), '')),
    )
  const { default: ts } = await import('typescript')
  const p = project(ts, await realpath(dir.path))
  try {
    await p.refresh(new AbortController().signal, p.probeImports(source))
    assert.equal(p.partial, true)
    assert.deepEqual([...p.files.keys()].sort(), ['/project/pkg/index.ts', '/project/pkg/leaf.ts'])
  } finally {
    p.service.dispose()
  }
})

test('the byte cap never displaces a small transitive dependency behind unrelated sources', async () => {
  await using dir = await temporary()
  await mkdir(join(dir.path, 'pkg'))
  const text = '// ' + 'a'.repeat(950_000)
  await Promise.all(
    Array.from({ length: 10 }, (_, i) => writeFile(join(dir.path, 'top' + i + '.ts'), text)),
  )
  await writeFile(join(dir.path, 'pkg', 'index.ts'), "export type {Value} from './leaf.js'")
  await writeFile(join(dir.path, 'pkg', 'leaf.ts'), 'export type Value = string')
  const { default: ts } = await import('typescript')
  const p = project(ts, await realpath(dir.path))
  try {
    await p.refresh(new AbortController().signal, p.probeImports(source))
    assert.equal(p.partial, true)
    assert.ok(p.files.has('/project/pkg/leaf.ts'))
    assert.ok([...p.files.values()].reduce((sum, file) => sum + file.size, 0) <= 8 * 1024 * 1024)
  } finally {
    p.service.dispose()
  }
})
