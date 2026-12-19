import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { addAbortListener, once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { environment, terminate } from '../plugins/command.ts'

type Launch = (file: string, args: string[], options: SpawnOptions) => ChildProcess

// Never search the workspace or PATH for a program to receive the private URL.
function candidates(env: NodeJS.ProcessEnv) {
  if (process.platform === 'win32') {
    const roots = [
      env['PROGRAMFILES(X86)'] ?? 'C:\\Program Files (x86)',
      env.PROGRAMFILES ?? 'C:\\Program Files',
      env.LOCALAPPDATA,
    ]
    return [
      'Microsoft/Edge/Application/msedge.exe',
      'Google/Chrome/Application/chrome.exe',
    ].flatMap((browser) =>
      roots.flatMap((dir) => (dir && isAbsolute(dir) ? [join(dir, browser)] : [])),
    )
  }
  if (process.platform === 'darwin')
    return ['Microsoft Edge', 'Google Chrome', 'Chromium'].map(
      (name) => '/Applications/' + name + '.app/Contents/MacOS/' + name,
    )
  return [
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/microsoft-edge',
    '/usr/bin/microsoft-edge-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/snap/bin/chromium',
  ]
}

/** A separate profile prevents reuse of a running browser and owns the window lifetime. */
export async function desktop(url: string, signal: AbortSignal, launch: Launch = spawn) {
  signal.throwIfAborted()
  if (!URL.parse(url) || !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/#[a-zA-Z0-9_-]{1,128}$/.test(url))
    throw Error('Invalid local desktop URL')
  const env = environment()
  if (process.platform !== 'win32') {
    for (const key of [
      'DISPLAY',
      'WAYLAND_DISPLAY',
      'XDG_RUNTIME_DIR',
      'XAUTHORITY',
      'DBUS_SESSION_BUS_ADDRESS',
    ]) {
      if (process.env[key]) env[key] = process.env[key]
    }
  }
  const profile = await mkdtemp(join(resolve(tmpdir()), 'aicode-desktop-')).catch(() => {
    throw Error('Could not create an isolated desktop profile. Try --web.')
  })
  try {
    const args = [
      '--user-data-dir=' + profile,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-mode',
      '--disable-background-networking',
      '--disable-extensions',
      '--disable-sync',
      '--app=' + url,
    ]
    for (const file of new Set(candidates(env))) {
      signal.throwIfAborted()
      try {
        const child = launch(file, args, {
          cwd: profile,
          env,
          shell: false,
          stdio: 'ignore',
          detached: process.platform !== 'win32',
        })
        using _cancel = addAbortListener(signal, () => terminate(child))
        const [code] = await once(child, 'close')
        signal.throwIfAborted()
        if (code === 0) return
        break
      } catch (error) {
        signal.throwIfAborted()
        const code = (error as NodeJS.ErrnoException)?.code
        if (code !== 'ENOENT' && code !== 'EACCES' && code !== 'ENOTDIR') break
      }
    }
    // Spawn errors can contain the full argument list, including the local access token.
    throw Error('Could not open a desktop window. Install Edge or Chrome, or use --web.')
  } finally {
    // Chromium helpers may hold profile files briefly after the window exits.
    await rm(profile, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
  }
}
