import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import console from 'node:console'
import { channel } from 'node:diagnostics_channel'
import { existsSync } from 'node:fs'
import { mkdtempDisposable } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { desktop } from '../dist/cli/desktop.js'
import { createHarness, interactive } from '../dist/index.js'
import { web } from '../dist/plugins/web/index.js'

// The real packaged page must load its script and authenticate, without a model or remote debugging.
await using project = await mkdtempDisposable(join(tmpdir(), 'aicode-window-'))
const root = project.path
const ui = web({ root, model: 'offline', persistent: false, access: 'read' })
const model = {
  complete() {
    throw Error('Unexpected model call')
  },
}
const app = await createHarness({ root, model, plugins: [interactive('desktop-smoke'), ui.plugin] })
const stop = new globalThis.AbortController()
const status = channel('http.server.response.finish')
const assets = new Set()
let profile
let binary
function observe({ request, response }) {
  if (response.statusCode !== 200) return
  assets.add(request.url)
  if (request.url === '/state' && request.method === 'POST') stop.abort()
}

try {
  const url = await ui.listen()
  const signal = globalThis.AbortSignal.any([stop.signal, globalThis.AbortSignal.timeout(20000)])
  status.subscribe(observe)
  try {
    await desktop(url, signal, (file, args, options) => {
      binary = basename(file)
      profile = options.cwd
      return spawn(file, ['--headless=new', ...args], { ...options, windowsHide: true })
    })
  } catch (error) {
    if (!stop.signal.aborted || error !== signal.reason) throw error
  }
  for (const path of ['/', '/client.js', '/style.css', '/state'])
    assert(assets.has(path), 'Missing ' + path)
  assert(profile && !existsSync(profile), 'Temporary browser profile still exists')
  console.log(
    'Desktop smoke passed with %s: assets, authenticated state and profile removal',
    binary,
  )
} finally {
  status.unsubscribe(observe)
  await app.fiber.dispose()
}
