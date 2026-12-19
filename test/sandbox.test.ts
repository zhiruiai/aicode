import assert from 'node:assert/strict'
import {
  copyFile,
  mkdtempDisposable,
  readFile,
  realpath,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { commandTool } from '../src/plugins/command.ts'

const image = 'registry.example:5555/org/node:24'
const executable = process.platform === 'win32' ? 'docker.exe' : 'docker'
const context = { signal: new AbortController().signal }
const temporary = () => mkdtempDisposable(join(tmpdir(), 'aicode-sandbox-'))

// On Windows a recently exited executable may remain briefly locked. Only retry
// disposal of the copied test CLI, never the command or its timeout assertions.
async function temporaryCli() {
  const dir = await temporary()
  return {
    path: dir.path,
    async [Symbol.asyncDispose]() {
      for (let attempt = 0; ; attempt++) {
        try {
          return await dir.remove()
        } catch (error) {
          if (
            process.platform !== 'win32' ||
            (error as NodeJS.ErrnoException).code !== 'EBUSY' ||
            attempt >= 5
          )
            throw error
          await delay(50 * (attempt + 1))
        }
      }
    },
  }
}

test('sandbox validates image references and never launches Docker from the workspace', async (t) => {
  await using root = await temporary()
  for (const sandbox of ['', '--privileged', 'bad name', 'registry/image;echo', 'abc@sha256:123']) {
    assert.throws(() => commandTool(root.path, { sandbox }), /image/)
  }
  const path = process.env.PATH
  t.after(() => {
    process.env.PATH = path
  })
  await writeFile(join(root.path, executable), 'invalid')
  await using redirected = await temporary()
  await writeFile(join(redirected.path, executable), 'invalid')
  const bin = join(await realpath(root.path), 'bin')
  await symlink(redirected.path, bin, 'junction')
  process.env.PATH = [root.path, bin].join(delimiter)
  const tool = commandTool(root.path, { sandbox: image })
  await assert.rejects(
    tool.execute({ program: process.execPath, args: ['--version'] }, context),
    /Docker CLI/,
  )
})

test('sandbox keeps user argv inside Docker and removes its named container after timeout', async (t) => {
  await using root = await temporary()
  await using cli = await temporaryCli()
  const path = process.env.PATH
  t.after(() => {
    process.env.PATH = path
  })
  // The copied Node binary receives "run" and "rm" as script filenames, without a daemon.
  await copyFile(process.execPath, join(cli.path, executable))
  await writeFile(
    join(cli.path, 'run'),
    `
    console.log(JSON.stringify(process.argv.slice(2)))
    if(process.argv.includes('hang')) setTimeout(()=>{},30000)`,
  )
  await writeFile(
    join(cli.path, 'rm'),
    "require('node:fs').writeFileSync('cleanup',process.argv.slice(2).join(' '))",
  )
  await writeFile(join(root.path, executable), 'invalid')
  process.env.PATH = [root.path, cli.path].join(delimiter)
  const program = 'npm'
  const args = ['run', '--privileged', '-v', '/host:/container']
  const tool = commandTool(root.path, {
    sandbox: image,
    allow: [
      [program, ...args],
      [program, 'hang'],
    ],
  })
  await assert.rejects(tool.execute({ program, args: [] }, context), /allowlist/)
  const response = await tool.execute({ program, args }, context)
  const flags: string[] = JSON.parse(response.slice('exit 0\n'.length))
  assert.deepEqual(flags.slice(-args.length - 2), ['--entrypoint=npm', image, ...args])
  assert.ok(
    flags.includes(
      `--mount=type=bind,source=${await realpath(root.path)},target=/workspace,readonly,bind-recursive=disabled`,
    ),
  )
  for (const flag of [
    '--rm',
    '--pull=never',
    '--read-only',
    '--network=none',
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges=true',
    '--memory=512m',
    '--cpus=1',
    '--pids-limit=128',
  ]) {
    assert.ok(flags.includes(flag), flag)
  }
  assert.ok(flags.some((flag) => flag.startsWith('--tmpfs=/tmp:')))
  assert.ok(flags.some((flag) => /^--user=[1-9]\d*:/.test(flag)))
  await assert.rejects(
    tool.execute({ program, args: ['hang'], timeoutMs: 100 }, context),
    /timed out/,
  )
  const cleanup = () => readFile(join(cli.path, 'cleanup'), 'utf8')
  const timedOut = await cleanup()
  assert.match(timedOut, /^--force --volumes aicode-[a-f0-9-]{36}$/)
  const controller = new AbortController()
  const result = tool.execute({ program, args: ['hang'] }, { signal: controller.signal })
  controller.abort(new Error('cancel sandbox'))
  await assert.rejects(result, /cancel sandbox/)
  assert.notEqual(await cleanup(), timedOut)
})
