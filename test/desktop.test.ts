import assert from 'node:assert/strict'
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { existsSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import test from 'node:test'
import { desktop } from '../src/cli/desktop.ts'

const url = 'http://127.0.0.1:43210/#' + 'a'.repeat(64)
const signal = new AbortController().signal

// Substitute a console-only Node child for every launch, including error paths.
const substitute = (script: string, options: SpawnOptions) =>
  spawn(process.execPath, ['-e', script], { ...options, windowsHide: true })

test('desktop opens one isolated app window, skips missing executables and removes its profile', async (t) => {
  const key = 'AICODE_TEST_DESKTOP_SECRET'
  process.env[key] = 'private'
  t.after(() => {
    delete process.env[key]
  })
  const attempts: string[] = []
  let profile = ''
  await desktop(url, signal, (file, args, options) => {
    attempts.push(file)
    assert.ok(isAbsolute(file))
    assert.equal(options.stdio, 'ignore')
    assert.equal(options.shell, false)
    assert.ok(options.env)
    assert.equal(options.env[key], undefined)
    assert.deepEqual(
      args.filter((arg) => arg.includes(url)),
      ['--app=' + url],
    )
    assert.ok(args.includes('--disable-background-mode') && args.includes('--disable-sync'))
    profile = String(options.cwd)
    assert.ok(args.includes('--user-data-dir=' + profile))
    assert.ok(existsSync(profile))
    if (attempts.length === 1)
      return spawn(join(profile, 'missing'), [], { ...options, windowsHide: true })
    return substitute("require('node:fs').writeFileSync('cache', 'test')", options)
  })
  assert.equal(new Set(attempts).size, 2)
  assert.equal(existsSync(profile), false)
})

test('abort waits for the substitute window to close before deleting its profile', async () => {
  const controller = new AbortController()
  const opened = Promise.withResolvers<ChildProcess>()
  let profile = ''
  const running = desktop(url, controller.signal, (_, __, options) => {
    profile = String(options.cwd)
    const child = substitute('setTimeout(() => {}, 5000)', options)
    child.once('spawn', () => opened.resolve(child))
    return child
  })
  const child = await opened.promise
  assert.ok(existsSync(profile))
  controller.abort()
  await assert.rejects(running, { name: 'AbortError' })
  assert.ok(child.exitCode !== null || child.signalCode !== null)
  assert.equal(existsSync(profile), false)
})

test('invalid targets and prior cancellation never launch a program', async () => {
  let called = false
  const reject = () => {
    called = true
    throw Error('unexpected launch')
  }
  for (const invalid of [
    'https://example.com/',
    'http://127.0.0.1:43210/',
    'http://127.0.0.1:43210@other/#secret',
    'http://127.0.0.1:99999/#secret',
    url + ' --extra',
  ])
    await assert.rejects(desktop(invalid, signal, reject), /Invalid local/)
  await assert.rejects(desktop(url, AbortSignal.abort(), reject), { name: 'AbortError' })
  assert.equal(called, false)
})

test('launch errors and abnormal exit suggest --web without echoing private arguments', async () => {
  for (const missing of [true, false]) {
    let profile = ''
    await assert.rejects(
      desktop(url, signal, (_, __, options) => {
        profile = String(options.cwd)
        if (missing) throw Object.assign(Error(url), { code: 'ENOENT' })
        return substitute('process.exitCode = 1', options)
      }),
      (error: Error) => error.message.includes('--web') && !error.message.includes(url),
    )
    assert.ok(profile)
    assert.equal(existsSync(profile), false)
  }
})
