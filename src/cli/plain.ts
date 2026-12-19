import { createInterface } from 'node:readline/promises'
import type { Readable, Writable } from 'node:stream'
import type { Context } from 'cordis'
import type { FileApproval } from '../plugins/workspace/index.ts'
import { printable, commandPreview } from '../plugins/terminal.ts'
import { errorText } from '../shared.ts'

export function plain(input: Readable = process.stdin, output: Writable = process.stderr) {
  let ask: ((message: string, signal: AbortSignal) => Promise<boolean>) | undefined
  const approveFile: FileApproval = async ({ diff }, signal) => ask?.(diff, signal) ?? false
  async function approveCommand(argv: readonly string[], signal: AbortSignal) {
    return ask?.(commandPreview(argv), signal) ?? false
  }
  async function run(
    ctx: Context,
    parent: AbortSignal,
    invoke: (line: string, session: string, signal: AbortSignal) => Promise<void>,
  ) {
    const closed = new AbortController()
    const signal = AbortSignal.any([parent, closed.signal])
    const rl = createInterface({ input, output, historySize: 100 })
    let current: AbortController | undefined
    rl.on('SIGINT', () => {
      if (current) current.abort()
      else rl.close()
    })
    rl.once('close', () => closed.abort())
    ask = async (message, stage) => {
      if (!current || signal.aborted || stage.aborted) return false
      output.write('\n' + printable(message) + '\n')
      const answer = await rl.question('确认执行？输入 yes 批准，回车拒绝 › ', {
        signal: AbortSignal.any([signal, stage]),
      })
      return answer.trim() === 'yes'
    }
    try {
      while (!signal.aborted) {
        const line = (await rl.question('aicode › ', { signal })).trim()
        if (line === '/exit') break
        if (!line) continue
        current = new AbortController()
        try {
          if (line.startsWith('/')) output.write(printable(await ctx.dialog.command(line)) + '\n')
          else await invoke(line, ctx.dialog.name, AbortSignal.any([current.signal, signal]))
        } catch (error) {
          if (!signal.aborted) output.write(printable(errorText(error)) + '\n')
        } finally {
          current = undefined
        }
      }
    } catch (error) {
      if (!signal.aborted) throw error
    } finally {
      ask = undefined
      rl.close()
    }
  }
  return { run, approveCommand, approveFile }
}
