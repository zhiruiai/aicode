import assert from 'node:assert/strict'
import { realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { test } from 'node:test'
import { commandTool } from '../src/plugins/command.ts'

const root = realpathSync.native(tmpdir())
const run = commandTool(root)
const context = { signal: new AbortController().signal }

test('allowlist freezes exact argv and never exposes its contents in the tool description', async () => {
  const program = process.execPath
  const args = ['-e', 'console.log(process.argv[1])', 'two words']
  const allow = [[program, ...args]]
  const restricted = commandTool(root, { allow })
  allow.push([program, '--help'])
  assert.doesNotMatch(restricted.description, /two words/)
  assert.equal(await restricted.execute({ program, args }, context), 'exit 0\ntwo words')
  for (const denied of [
    ['--help'],
    args.slice(0, -1),
    [...args, 'extra'],
    [...args.slice(0, -1), 'two', 'words'],
  ]) {
    await assert.rejects(restricted.execute({ program, args: denied }, context), /allowlist/)
  }
  await assert.rejects(
    commandTool(root, { allow: [] }).execute({ program, args }, context),
    /allowlist/,
  )
})

test('run uses the workspace, preserves literal arguments and limits the inherited environment', async () => {
  const key = 'AICODE_TEST_PRIVATE_VALUE'
  const literal = 'a b & echo injected | <x> %PATH% $HOME "$(pwd)"'
  process.env[key] = 'private'
  try {
    const probe =
      'console.log(process.cwd(), process.argv[1], process.env.AICODE_TEST_PRIVATE_VALUE)'
    const result = await run.execute(
      { program: process.execPath, args: ['-e', probe, literal] },
      context,
    )
    assert.equal(result, `exit 0\n${root} ${literal} undefined`)
  } finally {
    delete process.env[key]
  }
})

test('failed commands report exit code with bounded diagnostics, retaining the final error', async () => {
  const program = process.execPath
  const probe = "console.error('build', 'x'.repeat(100_000), 'line 9 failed'); process.exitCode = 3"
  await assert.rejects(run.execute({ program, args: ['-e', probe] }, context), (error: Error) => {
    assert.ok(error.message.length < 9000)
    assert.match(error.message, /^exit 3\nbuild .*line 9 failed$/s)
    return true
  })
})

test('a per-call timeout stops a long-running program', async () => {
  await assert.rejects(
    run.execute(
      { program: process.execPath, args: ['-e', 'setTimeout(() => {}, 3000)'], timeoutMs: 75 },
      context,
    ),
    /timed out after 75 ms/,
  )
})

test('a running command preserves caller cancellation', async () => {
  const controller = new AbortController()
  const result = run.execute(
    { program: process.execPath, args: ['-e', 'setTimeout(() => {}, 1000)'] },
    { signal: controller.signal },
  )
  controller.abort(new Error('stop requested'))
  await assert.rejects(result, /stop requested/)
})

test(
  'Windows npm.cmd executes via its Node entry point',
  { skip: process.platform !== 'win32' },
  async () => {
    const result = await run.execute({ program: 'npm.cmd', args: ['--version'] }, context)
    assert.match(result, /^exit 0\n\d+\.\d+\.\d+/)
  },
)
