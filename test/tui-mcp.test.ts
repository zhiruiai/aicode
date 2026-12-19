import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtempDisposable, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { boot } from '../src/core/index.ts'
import { interactive } from '../src/plugins/console.ts'
import { mcp } from '../src/plugins/mcp/index.ts'
import { database, sessions } from '../src/plugins/state.ts'
import { permissions, toolkit } from '../src/plugins/tools.ts'
import { registerMcp } from '../src/plugins/tui/mcp.ts'

const server = fileURLToPath(new URL('./fixtures/mcp-server.mjs', import.meta.url))
const options = {
  program: process.execPath,
  args: [server, 'modern', 'private-argument'],
  name: 'demo',
  root: process.cwd(),
  tools: ['test.echo'],
}
const name = 'mcp__demo__test_echo'

async function terminal(permission = { exec: true }, signal?: () => AbortSignal) {
  const ctx = await boot([database(), sessions, permissions(permission), toolkit(), interactive()])
  const selections: string[] = []
  const dispose = registerMcp(
    ctx,
    {
      async select(title, labels) {
        const item = selections.shift()
        assert.doesNotMatch([title, ...labels].join(' '), /private-argument|mcp-server/)
        if (!item) return
        const index = labels.findIndex((label) => label.includes(item))
        assert.notEqual(index, -1, 'Missing ' + item + ' in ' + title)
        return index
      },
    },
    signal,
  )
  return {
    ctx,
    async change(...steps: string[]) {
      selections.push(...steps)
      return ctx.dialog.command('/mcp')
    },
    async call(value: string) {
      const [result] = await ctx.tools.batch(
        [{ id: 'tool', name, arguments: JSON.stringify({ value }) }],
        AbortSignal.timeout(5000),
      )
      return result!
    },
    async [Symbol.asyncDispose]() {
      dispose()
      await ctx.fiber.dispose()
    },
  }
}

test('MCP menu only restarts configured servers and restores their allowlisted tools', async () => {
  await using ui = await terminal()
  const { ctx } = ui
  assert.match(await ui.change(), /--mcp/)
  await assert.rejects(ctx.dialog.command('/mcp arbitrary-program'))
  const mount = ctx.use(mcp(options))
  await mount
  assert.equal(await ui.change('demo'), '')
  assert.equal((await ui.call('echo')).content, 'echo')
  await ui.change('demo', '停用')
  assert.deepEqual(ctx.tools.specs(), [])
  assert.equal((await ui.call('missing')).ok, false)
  await ui.change('demo', '启用')
  assert.deepEqual(
    ctx.tools.specs().map((tool) => tool.name),
    [name],
  )
  assert.equal((await ui.call('exit')).ok, false)
  await ui.change('demo', '重连')
  const result = await ui.call('recovered')
  assert.equal(result.content, 'recovered')
  assert.equal(result.access, 'exec')
  await mount.dispose()
  assert.deepEqual(ctx.tools.specs(), [])
  assert.match(await ui.change(), /--mcp/)
})

test('failed activation rolls back its partial tools and leaves other servers untouched', async () => {
  await using ui = await terminal()
  const { ctx } = ui
  await ctx.use(mcp({ ...options, tools: ['hidden', 'test.echo'] }))
  await ctx.use(mcp({ ...options, name: 'independent', args: [server, 'legacy'] }))
  await ui.change('demo', '停用')
  const remove = ctx.tools.add({
    name,
    description: 'owner',
    access: 'read',
    parameters: {},
    async execute() {
      return 'owner'
    },
  })
  await assert.rejects(ui.change('demo', '启用'), /duplicate/)
  assert.deepEqual(
    ctx.tools.specs().map((t) => t.name),
    ['mcp__independent__test_echo', name],
  )
  assert.equal((await ui.call('unchanged')).content, 'owner')
  remove()
  await ui.change('demo', '启用')
  assert.equal((await ui.call('available')).content, 'available')
  assert.equal(ctx.tools.specs().length, 3)
})

test('re-enabling rechecks exec permission and cannot resurrect an unloaded server', async () => {
  const policy = { exec: true }
  await using ui = await terminal(policy)
  const { ctx } = ui
  const mount = ctx.use(mcp(options))
  await mount
  await ui.change('demo', '停用')
  policy.exec = false
  await assert.rejects(ui.change('demo', '启用'), /exec permission/)
  assert.deepEqual(ctx.tools.specs(), [])
  policy.exec = true
  const task = ui.change('demo', '启用')
  await mount.dispose()
  await assert.rejects(task)
  assert.deepEqual(ctx.tools.specs(), [])
})

for (const phase of ['server/discover', 'initialize', 'tools/list']) {
  test(
    'cancelled MCP reconnect closes the pending process during ' + phase,
    { timeout: 8000 },
    async () => {
      await using dir = await mkdtempDisposable(join(tmpdir(), 'aicode-mcp-cancel-'))
      const stop = new AbortController()
      await using ui = await terminal(undefined, () => stop.signal)
      const program = `
      import {existsSync,writeFileSync} from 'node:fs'
      import {createInterface} from 'node:readline'
      const phase=${JSON.stringify(phase)}
      for await(const line of createInterface({input:process.stdin})){
        const {method,id}=JSON.parse(line)
        if(phase==='initialize'&&method==='server/discover'&&existsSync('slow')) {
          console.log(JSON.stringify({jsonrpc:'2.0',id,error:{code:-32601,message:'unsupported'}}))
          continue
        }
        if (method===phase && existsSync('slow')) {
          writeFileSync('waiting','')
          continue
        }
        if(!id)continue
        const result=method==='server/discover'
          ? {supportedVersions:['2026-07-28'],capabilities:{tools:{}}}
          : {tools:[{name:'test.echo',inputSchema:{type:'object'}}]}
        console.log(JSON.stringify({jsonrpc:'2.0',id,result}))
      }
      if(existsSync('waiting'))writeFileSync('closed','')
    `
      await ui.ctx.use(
        mcp({
          ...options,
          root: dir.path,
          timeoutMs: 2000,
          args: ['--input-type=module', '-e', program],
        }),
      )
      await writeFile(join(dir.path, 'slow'), '')
      const pending = ui.change('demo', '重连')
      for (let i = 0; i < 200 && !existsSync(join(dir.path, 'waiting')); i++) await wait(10)
      assert.ok(existsSync(join(dir.path, 'waiting')))
      stop.abort()
      await assert.rejects(pending, { name: 'AbortError' })
      assert.deepEqual(ui.ctx.tools.specs(), [])
      assert.ok(existsSync(join(dir.path, 'closed')))
    },
  )
}
