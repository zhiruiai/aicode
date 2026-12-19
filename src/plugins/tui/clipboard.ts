import { execFile } from 'node:child_process'
import { access } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { environment } from '../command.ts'

const read = promisify(execFile)
const maxBuffer = 4 * 1024 * 1024
// Fixed helper, no user input. Read only an image after an explicit user action.
export async function clipboardImage(signal: AbortSignal) {
  const opts = {
    signal,
    timeout: 10000,
    maxBuffer,
    env: environment(),
    windowsHide: true,
    encoding: 'buffer' as const,
  }
  try {
    if (process.platform === 'win32') {
      const exe = join(
        process.env.SystemRoot ?? 'C:\\Windows',
        'System32',
        'WindowsPowerShell',
        'v1.0',
        'powershell.exe',
      )
      const script = [
        'Add-Type -AssemblyName System.Windows.Forms',
        '$im=[Windows.Forms.Clipboard]::GetImage()',
        'if($null -eq $im -or [long]$im.Width*$im.Height -gt 24000000){ exit 1 }',
        '$im.Save([Console]::OpenStandardOutput(),[Drawing.Imaging.ImageFormat]::Png)',
        '$im.Dispose()',
      ].join(';')
      return (await read(exe, ['-NoProfile', '-NonInteractive', '-STA', '-Command', script], opts))
        .stdout
    }
    const choices =
      process.platform === 'darwin'
        ? [
            ['/opt/homebrew/bin/pngpaste', '-'],
            ['/usr/local/bin/pngpaste', '-'],
          ]
        : [
            ['/usr/bin/wl-paste', '--type', 'image/png'],
            ['/usr/bin/xclip', '-selection', 'clipboard', '-t', 'image/png', '-o'],
          ]
    for (const [file, ...args] of choices) {
      if (
        !file ||
        !(await access(file).then(
          () => true,
          () => false,
        ))
      )
        continue
      return (
        await read(file, args, {
          ...opts,
          env: {
            ...opts.env,
            DISPLAY: process.env.DISPLAY,
            WAYLAND_DISPLAY: process.env.WAYLAND_DISPLAY,
            XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
          },
        })
      ).stdout
    }
  } catch {
    signal.throwIfAborted()
  }
  throw Error('无法读取剪贴板图片，可使用 /attach 工作区图片路径')
}
