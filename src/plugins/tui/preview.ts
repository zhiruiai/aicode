import { randomInt } from 'node:crypto'
import type { ImageAttachment } from '../../contracts.ts'
import { validateImages } from '../images.ts'

/** Passive detection only. Never send capability queries into the keyboard input stream. */
export function graphics(env: NodeJS.ProcessEnv) {
  if (env.TMUX || env.STY || /^(?:dumb|screen|tmux)/.test(env.TERM ?? '')) return
  if (env.TERM === 'xterm-kitty' || env.TERM === 'xterm-ghostty' || env.TERM_PROGRAM === 'ghostty')
    return 'kitty'
  if (env.TERM_PROGRAM === 'iTerm.app' || env.TERM_PROGRAM === 'WezTerm') return 'iterm'
  return undefined
}

export interface Preview {
  images: readonly ImageAttachment[]
  columns: number
  rows: number
  draw: string
  clear: string
}

/** Only attachments can reach this channel. Do not include filenames, model text or tool output. */
export function preview(
  protocol: ReturnType<typeof graphics>,
  images: readonly ImageAttachment[] | undefined,
  columns: number,
  rows: number,
  previous?: Preview,
): Preview | undefined {
  if (!protocol || !images?.length || columns < 30 || rows < 3) return
  if (previous?.images === images && previous.columns === columns && previous.rows === rows)
    return previous
  // Kitty accepts PNG directly. OSC 1337 must fit its header and data in 1 MiB.
  const visible = (img: ImageAttachment) =>
    protocol === 'kitty' ? img.mimeType === 'image/png' : img.data.length <= 1_000_000
  if (!images.some(visible)) return
  try {
    validateImages(images)
  } catch {
    return
  }
  const width = Math.floor(columns / images.length)
  const base = randomInt(1, 0xfffffffc)
  let draw = ''
  let clear = ''
  for (const [i, image] of images.entries()) {
    if (!visible(image)) continue
    const { data } = image
    const at = '\x1b[3;' + (2 + i * width) + 'H'
    if (protocol === 'iterm') {
      draw +=
        at + '\x1b]1337;File=inline=1;width=' + width + ';height=' + rows + ':' + data + '\x07'
      continue
    }
    const header = Buffer.from(data.slice(0, 32), 'base64')
    if (header.length < 24 || header.toString('latin1', 12, 16) !== 'IHDR') continue
    const w = header.readUInt32BE(16),
      h = header.readUInt32BE(20)
    if (!w || !h || w * h > 24_000_000) continue
    // A typical cell is about twice as tall as it is wide.
    const cols = Math.min(width, Math.max(1, Math.round((rows * 2 * w) / h)))
    const height = Math.min(rows, Math.max(1, Math.round((width * h) / (2 * w))))
    const id = base + i
    let options = 'a=T,f=100,C=1,i=' + id + ',c=' + cols + ',r=' + height + ','
    draw += at
    for (let j = 0; j < data.length; j += 4096) {
      const more = j + 4096 < data.length ? 1 : 0
      draw += '\x1b_G' + options + 'q=2,m=' + more + ';' + data.slice(j, j + 4096) + '\x1b\\'
      options = ''
    }
    clear += '\x1b_Ga=d,d=I,i=' + id + ',q=2\x1b\\'
  }
  return draw ? { images, columns, rows, draw, clear } : undefined
}
