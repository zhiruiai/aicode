import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempDisposable, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, isAbsolute } from 'node:path'
import { readText } from '../plugins/workspace/files.ts'
import { environment } from '../plugins/command.ts'

/** The editor is operator-supplied, never a shell expression or a project setting. */
export async function externalEditor(text: string, signal: AbortSignal) {
  const command = process.env.AICODE_EDITOR ?? process.env.VISUAL ?? process.env.EDITOR
  if (!command) throw Error('请设置 EDITOR 或 AICODE_EDITOR 为编辑器路径')
  const argv: unknown = command.startsWith('[') ? JSON.parse(command) : [command]
  if (
    !Array.isArray(argv) ||
    !argv.length ||
    argv.some((arg) => typeof arg !== 'string' || arg.includes('\0')) ||
    (!isAbsolute(argv[0]) && !/^[a-zA-Z0-9][\w.-]*$/.test(argv[0]))
  )
    throw Error('编辑器请使用可执行文件路径或 JSON 参数数组')
  await using dir = await mkdtempDisposable(join(tmpdir(), 'aicode-editor-'))
  const file = join(dir.path, 'prompt.md')
  await writeFile(file, text, { mode: 0o600, flag: 'wx', signal })
  const [exe, ...args] = argv
  const child = spawn(exe, [...args, file], {
    cwd: dir.path,
    stdio: 'inherit',
    signal,
    env: environment(),
  })
  const [code] = await once(child, 'close')
  if (code !== 0) throw Error('编辑器退出异常，已保留原稿')
  return (await readText(file, signal)).content.replace(/^\uFEFF/, '').replace(/\r?\n$/, '')
}
