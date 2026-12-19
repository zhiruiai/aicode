import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import console from 'node:console'
import { randomUUID } from 'node:crypto'
import { chmod, mkdtempDisposable, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { parseArgs } from 'node:util'
import { commandTool, environment } from '../src/plugins/command.ts'
import { dockerSandbox } from '../src/plugins/sandbox.ts'

// Only this self-contained probe crosses into the container.
async function probe() {
  const assert = (await import('node:assert/strict')).default
  const { readFileSync, writeFileSync, statfsSync } = await import('node:fs')
  const { networkInterfaces } = await import('node:os')
  const read = (path) => readFileSync(path, 'utf8').trim()
  assert.equal(process.platform, 'linux')
  assert.equal(process.cwd(), '/workspace')
  assert.equal(process.argv[2], '--network=host')
  assert.ok(process.getuid() > 0)
  assert.equal(process.env.HOME, '/tmp')
  assert.equal(process.env.AICODE_TEST_SECRET, undefined)
  assert.deepEqual(Object.keys(networkInterfaces()), ['lo'])
  const status = read('/proc/self/status')
  assert.match(status, /^CapEff:\s+0+$/m)
  assert.match(status, /^NoNewPrivs:\s+1$/m)
  const mounts = read('/proc/self/mountinfo')
    .split('\n')
    .map((line) => line.split(' '))
  const options = (dir) => mounts.find((fields) => fields[4] === dir)[5].split(',')
  for (const dir of ['/', '/workspace']) {
    assert.ok(options(dir).includes('ro'), dir + ' must be read-only')
    assert.throws(() => writeFileSync(dir + '/denied', 'x'), { code: 'EROFS' })
  }
  for (const flag of ['rw', 'noexec', 'nosuid', 'nodev']) assert.ok(options('/tmp').includes(flag))
  const fs = statfsSync('/tmp')
  assert.equal(fs.type, 0x01021994) // TMPFS_MAGIC
  assert.ok(fs.blocks * fs.bsize <= 128 * 1024 * 1024)
  writeFileSync('/tmp/allowed', 'ok')
  assert.equal(read('/tmp/allowed'), 'ok')
  const limit = (key) => read('/sys/fs/cgroup/' + key)
  assert.equal(limit('memory.max'), '536870912')
  assert.equal(limit('memory.swap.max'), '0')
  assert.equal(limit('pids.max'), '128')
  const [quota, period] = limit('cpu.max').split(' ').map(Number)
  assert.equal(quota / period, 1)
  console.log('sandbox-ok', process.platform, process.arch, process.version)
}

// For Docker Desktop without host sharing, replace only the workspace bind mount.
async function runVolume(root, image, args) {
  const env = environment()
  using config = dockerSandbox(root, image)('node', args, env)
  const docker = (argv) =>
    execFileSync(config.file, argv, {
      cwd: config.cwd,
      env,
      windowsHide: true,
      timeout: 30000,
      encoding: 'utf8',
    }).trim()
  const volume = 'aicode-probe-' + randomUUID()
  const mount = '--mount=type=volume,source=' + volume + ',target=/workspace,volume-nocopy'
  assert.equal(docker(['volume', 'create', volume]), volume)
  try {
    const id = docker([
      'create',
      '--pull=never',
      '--network=none',
      mount,
      '--entrypoint=node',
      image,
    ])
    try {
      docker(['cp', join(root, 'probe.mjs'), id + ':/workspace/probe.mjs'])
    } finally {
      docker(['rm', '--volumes', id])
    }
    return docker(
      config.args.map((arg) => (arg.startsWith('--mount=') ? mount + ',readonly' : arg)),
    )
  } finally {
    await config.cleanup()
    docker(['volume', 'rm', volume])
  }
}

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { volume: { type: 'boolean' } },
})
if (positionals.length > 1) throw Error('Expected at most one local Node image')
const image = positionals[0] ?? 'node:24-alpine'
const args = ['probe.mjs', '--network=host']
await using fixture = await mkdtempDisposable(join(tmpdir(), 'aicode-probe-'))
await writeFile(join(fixture.path, 'probe.mjs'), 'await (' + probe + ')()\n')
await chmod(join(fixture.path, 'probe.mjs'), 0o644)
await chmod(fixture.path, 0o755)
process.env.AICODE_TEST_SECRET = 'fixture-only'
const result = values.volume
  ? await runVolume(fixture.path, image, args)
  : await commandTool(fixture.path, { sandbox: image }).execute(
      { program: 'node', args, timeoutMs: 30000 },
      { signal: new globalThis.AbortController().signal },
    )
assert.match(result, /^sandbox-ok linux /m)
console.log(
  values.volume ? 'volume' : 'bind',
  result.split('\n').find((line) => line.startsWith('sandbox-ok ')),
)
