import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHarness } from '../src/preset.ts'
import { interactive } from '../src/plugins/console.ts'

test('a declined host command never starts and does not count as a completed check', async (t) => {
  let decisions = 0
  const ctx = await createHarness({
    model: {
      async complete() {
        throw Error('unexpected model call')
      },
    },
    exec: true,
    async approveCommand(argv, signal) {
      decisions++
      assert.equal(signal.aborted, false)
      assert.deepEqual(argv, [process.execPath, '--version'])
      return false
    },
  })
  t.after(ctx.fiber.dispose)
  let completed = 0
  ctx.on('command/end', () => {
    completed++
  })
  const [result] = await ctx.tools.batch(
    [
      {
        id: '1',
        name: 'run',
        arguments: JSON.stringify({ program: process.execPath, args: ['--version'] }),
      },
    ],
    new AbortController().signal,
  )
  assert.match(result!.content, /denied/i)
  assert.equal(decisions, 1)
  assert.equal(completed, 0)
})

test('commands register with their plugin, branch without another model call and unload', async (t) => {
  const ctx = await createHarness({
    model: {
      async complete() {
        return { content: 'one', calls: [] }
      },
    },
    plugins: [interactive('main')],
  })
  t.after(ctx.fiber.dispose)
  const shell = ctx.dialog
  const plugin = ctx.use({
    name: 'custom-ui',
    inject: ['dialog'],
    apply(host) {
      host.effect(() => host.dialog.add('where', '显示会话', () => shell.name))
    },
  })
  await plugin
  assert.equal(await shell.command('/where'), 'main')
  await ctx.agent.run('first', { session: shell.name })
  await shell.command('/fork branch')
  assert.equal(await shell.command('/where'), 'branch')
  assert.match(await shell.command('/log'), /first/)
  await shell.command('/switch main')
  assert.equal(shell.name, 'main')
  await plugin.dispose()
  await assert.rejects(shell.command('/where'), /未知/)
  await assert.rejects(shell.command('/new main'), /已存在/)
  assert.equal(shell.name, 'main')
})

test('the operator can decline an external tool before execution without losing read access', async (t) => {
  const { register } = await import('../src/plugins/tools.ts')
  const seen: string[] = []
  let started = false
  const ctx = await createHarness({
    model: {
      async complete() {
        throw Error('unexpected model call')
      },
    },
    exec: true,
    plugins: [
      register('external', [
        {
          name: 'plugin_action',
          description: 'demo',
          access: 'exec',
          parameters: { type: 'object' },
          async execute() {
            started = true
            return 'done'
          },
        },
      ]),
    ],
    async approveTool(call) {
      seen.push(call.name)
      return false
    },
  })
  t.after(ctx.fiber.dispose)
  const [read, result] = await ctx.tools.batch(
    [
      { id: '1', name: 'read', arguments: '{"path":"package.json"}' },
      { id: '2', name: 'plugin_action', arguments: '{}' },
    ],
    new AbortController().signal,
  )
  assert.ok(read?.ok)
  assert.equal(result?.ok, false)
  assert.deepEqual(seen, ['plugin_action'])
  assert.equal(started, false)
})
