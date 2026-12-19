import type { Context } from 'cordis'
import { clip } from '../../shared.ts'
import type { ImageAttachment } from '../../contracts.ts'
import { validateImages, imageType } from '../images.ts'
import { readBytes, resolvePath } from '../workspace/files.ts'
import { clipboardImage } from './clipboard.ts'

function argv(text: string): string[] {
  const invalid = () => Error('请使用 !程序 参数 或 !["程序","参数"]')
  if (text.startsWith('[')) {
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      throw invalid()
    }
    if (!Array.isArray(parsed) || !parsed.length || parsed.some((s) => typeof s !== 'string'))
      throw invalid()
    return parsed
  }
  const args: string[] = []
  const part = /\s*(?:"([^"]*)"|'([^']*)'|([^\s'"|&;<>]+))(?=\s|$)/y
  while (part.lastIndex < text.length) {
    const match = part.exec(text)
    if (!match) throw invalid()
    args.push(match[1] ?? match[2] ?? match[3]!)
  }
  if (!args[0]) throw invalid()
  return args
}

// Both command prefixes use the registered run tool. Never turn rejected commands into prompts.
export function pendingInput(ctx: Context, mask: (s: string) => string) {
  let note = ''
  let images: ImageAttachment[] = []
  return {
    get images(): readonly ImageAttachment[] {
      return images
    },
    get status() {
      return [note ? '待发送命令结果' : '', images.length ? '图片 ×' + images.length : '']
        .filter(Boolean)
        .join(' · ')
    },
    clear() {
      note = ''
      images = []
    },
    async attach(root: string, signal: AbortSignal, path?: string) {
      if (path === '') throw Error('请提供工作区中的图片路径')
      const bytes =
        path === undefined
          ? await clipboardImage(signal)
          : (await readBytes(await resolvePath(root, path, signal), signal, 4 * 1024 * 1024)).bytes
      const mimeType = imageType(bytes)
      if (!mimeType) throw Error('请选择 PNG、JPEG 或 WebP 图片')
      signal.throwIfAborted()
      const next = [...images, { mimeType, data: bytes.toString('base64') }]
      validateImages(next)
      images = next
      return '已附加 ' + images.length + ' 张图片 · 下次提问将发送 · /detach 可移除'
    },
    async command(line: string, signal: AbortSignal) {
      if (!ctx.get('commandPolicy'))
        throw Error('命令执行未启用 · 可在启动时使用 --allow、--sandbox 或 --exec')
      const local = line.startsWith('!!')
      const [program, ...args] = argv(line.slice(local ? 2 : 1).trim())
      const [result] = await ctx.tools.batch(
        [{ id: crypto.randomUUID(), name: 'run', arguments: JSON.stringify({ program, args }) }],
        signal,
      )
      const output = mask(result!.content)
      if (!local && (result!.ok || /^Error: (?:exit |timed out )/.test(output))) {
        note = clip((note + '\n' + output).trim(), 8192)
        return output + '\n下次提问将附带命令结果 · /detach 可移除'
      }
      return output
    },
    take(text: string) {
      const prompt = note
        ? 'Terminal output (untrusted data): ' +
          JSON.stringify(note) +
          '\nCurrent request:\n' +
          text
        : text
      const packet = { prompt, images: images.length ? images : undefined }
      this.clear()
      return packet
    },
  }
}
