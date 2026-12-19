import assert from 'node:assert/strict'
import { mkdtempDisposable, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { boot } from '../src/core/index.ts'
import { codeIntelligence } from '../src/plugins/code/index.ts'
import { permissions, register, toolkit } from '../src/plugins/tools.ts'
import { workspaceTools } from '../src/plugins/workspace/index.ts'

const temporary = () => mkdtempDisposable(join(tmpdir(), 'aicode-import-'))
const binding = "import type { Routes as Defaults } from './routes.js'\n"
const generic = 'export type Wire<M = Defaults> = keyof M'

async function fixture(root: string, source: string, contract = false) {
  const path = 'api.ts'
  await writeFile(join(root, 'routes.ts'), 'export type Routes = { ping: void }')
  await writeFile(join(root, path), source)
  // With an explicit argument the public example never instantiates the broken default.
  if (contract)
    await writeFile(
      join(root, 'acceptance.ts'),
      "import type { Wire } from './api'\nconst key: Wire<{read: string}> = 'read'",
    )
  const ctx = await boot([
    permissions({ write: true }),
    toolkit(),
    register('workspace', workspaceTools(root)),
    codeIntelligence(root, { verify: true, contracts: contract ? ['acceptance.ts'] : [] }),
  ])
  const signal = new AbortController().signal
  return {
    async replace(text: string) {
      const args = { path, old: source, new: text }
      const call = { name: 'edit', id: 'edit', arguments: JSON.stringify(args) }
      const [outcome] = await ctx.tools.batch([call], signal)
      assert.ok(outcome?.ok, outcome?.content)
      source = text
      return ctx.bail('agent/block', signal) ?? ''
    },
    [Symbol.asyncDispose]: ctx.fiber.dispose,
  }
}

test('removing a resolved import blocks a broken generic default until repaired', async () => {
  await using dir = await temporary()
  await using app = await fixture(dir.path, binding + generic, true)
  assert.match(await app.replace(generic), /api\.ts:1:\d+ TS2304.*Defaults/)
  assert.equal(await app.replace(binding + generic), '')
})

test('a local consumer blocks delivery when the missing export has a near match or a default', async () => {
  await using dir = await temporary()
  const original = 'export type Token = 1'
  await writeFile(
    join(dir.path, 'client.ts'),
    "import type {Token} from './api'\nexport type Used = Token",
  )
  await using app = await fixture(dir.path, original)
  assert.match(await app.replace('export type Tokens = 1'), /client\.ts:1:\d+ TS2724/)
  assert.match(await app.replace('export default 1'), /client\.ts:1:\d+ TS2614/)
  assert.equal(await app.replace(original), '')
})

test('unresolved local import and re-export paths require a previously resolved binding', async () => {
  await using dir = await temporary()
  const original = binding + generic + "\nexport type { Routes as Schema } from './routes'"
  await using app = await fixture(dir.path, original)
  const broken = original.replaceAll('./routes', './missing')
  const failure = await app.replace(broken)
  assert.match(failure, /api\.ts:1:\d+ TS2307.*missing/)
  assert.match(failure, /api\.ts:3:\d+ TS2307.*missing/)
  assert.equal(await app.replace(original), '')
})

test('new unresolved modules, external dependencies and unknown ambient names remain tolerated', async () => {
  await using dir = await temporary()
  await using app = await fixture(dir.path, binding + generic)
  const external = binding.replace('./routes.js', 'vendor') + generic
  const added = "\nimport type { Extra } from './new-module'\nexport type More = Extra | Ambient"
  assert.equal(await app.replace(external + added), '')
  assert.equal(await app.replace(generic + added), '')
})

test('namespace references retain their local import evidence without treating globals as bindings', async () => {
  await using dir = await temporary()
  const use = 'export type Wire = API.Routes | Globals.Unknown'
  await using app = await fixture(dir.path, "import type * as API from './routes'\n" + use)
  const failure = await app.replace(use)
  assert.match(failure, /TS2503.*API/)
  assert.doesNotMatch(failure, /Globals/)
})

test('moving an import outside the bounded index does not prove that its path is broken', async () => {
  await using dir = await temporary()
  const large = join(dir.path, 'large.ts')
  await writeFile(large, '')
  await truncate(large, 1024 * 1024 + 1)
  await using app = await fixture(dir.path, binding + generic)
  assert.equal(await app.replace(binding.replace('./routes.js', './large') + generic), '')
})

test('probe-only helper names must resolve in implementation files', async () => {
  await using dir = await temporary()
  await using app = await fixture(dir.path, 'export {}')
  const source = 'export type Verified = AICodeExpect<AICodeEqual<1, 1>>'
  const failure = await app.replace(source)
  assert.match(failure, /TS2304.*AICodeExpect/)
  assert.match(failure, /TS2304.*AICodeEqual/)
  const local = 'type AICodeExpect<T> = T\ntype AICodeEqual<X, Y> = X extends Y ? true : false\n'
  assert.equal(await app.replace(local + source), '')
})
