import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { boot } from '../src/core/index.ts'
import { mcp, type McpOptions } from '../src/plugins/mcp/index.ts'
import { permissions, toolkit } from '../src/plugins/tools.ts'

const server = fileURLToPath(new URL('./fixtures/mcp-server.mjs', import.meta.url))
const options: McpOptions = {
  root: process.cwd(),
  program: process.execPath,
  name: 'demo',
  args: [server],
  tools: ['test.echo'],
}
const signal = new AbortController().signal
const name = 'mcp__demo__test_echo'
const echo = (value: string) => ({ id: 't', name, arguments: JSON.stringify({ value }) })

for (const era of ['modern', 'legacy']) {
  test(`MCP ${era} negotiates, follows pages and only exposes allowed names until unload`, async (t) => {
    const app = await boot([toolkit(), permissions({ exec: true })])
    t.after(app.fiber.dispose)
    const mount = app.use(mcp({ ...options, args: [server, era] }))
    await mount
    assert.deepEqual(app.tools.specs(), [
      {
        name,
        description: 'Echo',
        parameters: { type: 'object', properties: { value: { type: 'string' } } },
      },
    ])
    const [a, b, c] = await app.tools.batch(
      [echo('你好\nworld'), echo('fail'), { ...echo('x'), name: 'mcp__demo__hidden' }],
      signal,
    )
    assert.equal(a?.content, '你好\nworld')
    assert.equal(a?.access, 'exec')
    assert.equal(b?.ok, false)
    assert.match(b?.content ?? '', /fail/)
    assert.equal(c?.ok, false)
    const [empty] = await app.tools.batch([echo('none')], signal)
    assert.equal(empty?.ok, true)
    await mount.dispose()
    assert.deepEqual(app.tools.specs(), [])
  })
}

test('exec authorization and unambiguous allowlists are required before launching', async () => {
  assert.throws(() => mcp({ ...options, tools: [] }))
  assert.throws(() => mcp({ ...options, tools: ['f.a', 'f_a'] }), /duplicate/i)
  assert.throws(() => mcp({ ...options, tools: ['a'.repeat(60)] }), /64/)
  await assert.rejects(
    boot([toolkit(), permissions(), mcp({ ...options, program: 'would-not-exist' })]),
    /exec permission/,
  )
})

test('timeouts and aborts cancel exactly one request each, ignoring late results', async (t) => {
  const app = await boot([
    toolkit(),
    permissions({ exec: true }),
    mcp({ ...options, timeoutMs: 1000 }),
  ])
  t.after(app.fiber.dispose)
  const abort = new AbortController()
  const task = app.tools.batch([echo('wait')], abort.signal)
  setImmediate(() => abort.abort())
  await assert.rejects(task, { name: 'AbortError' })
  const [failure, success] = await app.tools.batch([echo('wait'), echo('count')], signal)
  assert.equal(failure?.ok, false)
  assert.match(failure?.content ?? '', /timeout/i)
  assert.equal(success?.content, '{"cancelled":2}')
})

for (const [fault, diagnostic] of [
  ['huge', /1 MiB/],
  ['bad', /Malformed/],
  ['exit', /exited|closed/],
] as const) {
  test(`MCP closes on ${fault} and rejects further calls`, { timeout: 5000 }, async (t) => {
    const app = await boot([toolkit(), permissions({ exec: true }), mcp(options)])
    t.after(app.fiber.dispose)
    for (const item of await app.tools.batch([echo(fault), echo('after')], signal)) {
      assert.equal(item.ok, false)
      assert.match(item.content, diagnostic)
    }
  })
}
