import assert from 'node:assert/strict'
import { mkdtempDisposable, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { boot } from '../src/core/index.ts'
import { languageServer, lspConfig } from '../src/plugins/lsp/index.ts'
import { permissions, toolkit } from '../src/plugins/tools.ts'

const fixture = fileURLToPath(new URL('./fixtures/lsp-server.mjs', import.meta.url))
const config = { program: process.execPath, args: [fixture], languageId: 'typescript' }
const signal = new AbortController().signal
const path = 'source file.ts'
const temporary = () => mkdtempDisposable(join(tmpdir(), 'aicode-lsp-'))
async function connect(root: string, timeoutMs?: number) {
  const ctx = await boot([
    permissions({ exec: true }),
    toolkit(),
    languageServer({ ...config, root, timeoutMs }),
  ])
  return {
    tools: ctx.tools,
    [Symbol.asyncDispose]: async () => {
      await ctx.fiber.dispose()
    },
  }
}
const query = (op: string, file = path) => ({
  id: op,
  name: 'lsp',
  arguments: JSON.stringify({ op, path: file, line: 2, column: 4 }),
})

test('language servers require an explicit executable permission and trusted configuration', async () => {
  assert.throws(() => lspConfig.parse({ ...config, root: process.cwd() }))
  assert.throws(() => lspConfig.parse({ ...config, timeoutMs: 0 }))
  const plugin = languageServer({ ...config, root: process.cwd(), program: 'does-not-exist' })
  await assert.rejects(boot([permissions(), toolkit(), plugin]), /exec permission/)
})

test('definition links and references return only workspace locations in 1-based coordinates', async () => {
  await using dir = await temporary()
  await writeFile(join(dir.path, path), 'first\nsecond')
  await writeFile(join(dir.path, '.env'), 'secret')
  await using app = await connect(dir.path)
  const locations = await app.tools.batch([query('definition'), query('references')], signal)
  assert.deepEqual(
    locations.map((row) => row.content),
    [path + ':2:4', path + ':2:4'],
  )
})

test('a timed out request is cancelled and releases its document', async () => {
  await using dir = await temporary()
  const root = dir.path
  await writeFile(join(root, path), 'wait')
  // This deadline also covers the child process's initialize handshake.
  // The fixture never answers this hover, so cancellation remains mandatory.
  await using app = await connect(root, 5000)
  const [timeout] = await app.tools.batch([query('hover')], signal)
  assert.match(timeout?.content ?? '', /timeout/i)
  await writeFile(join(root, path), 'updated')
  const [after] = await app.tools.batch([query('hover')], signal)
  assert.match(after?.content ?? '', /cancelled=1/)
})

test('oversized LSP responses are refused before reading the body', async () => {
  const plugin = languageServer({ ...config, args: [fixture, 'huge'], root: process.cwd() })
  await assert.rejects(boot([permissions({ exec: true }), toolkit(), plugin]), /1 MiB/)
})

test('hover follows UTF-8 disk edits and permits only guarded workspace paths', async () => {
  await using dir = await temporary()
  const root = dir.path
  const app = await boot([permissions({ exec: true }), toolkit()])
  try {
    const mount = app.use(languageServer({ ...config, root }))
    await mount
    await writeFile(join(root, path), 'first\n世界 symbol')
    const [first, blocked] = await app.tools.batch(
      [query('hover'), query('hover', '../escape.ts')],
      signal,
    )
    assert.equal(first?.content, 'first\n世界 symbol\n1:3 cancelled=0')
    assert.equal(first?.access, 'read')
    assert.equal(blocked?.ok, false)
    await writeFile(join(root, path), 'other\ntext')
    const [after] = await app.tools.batch([query('hover')], signal)
    assert.equal(after?.content, 'other\ntext\n1:3 cancelled=0')
    await mount.dispose()
    assert.deepEqual(app.tools.specs(), [])
    assert.equal(await readFile(join(root, 'stopped'), 'utf8'), 'yes')
  } finally {
    await app.fiber.dispose()
  }
})
