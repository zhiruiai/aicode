import type { Readable } from 'node:stream'

export type Input = Readable & { isRaw: boolean; setRawMode(enabled: boolean): unknown }

export interface Pointer {
  x: number
  y: number
  wheel: -1 | 0 | 1
}

// readline reports CSI < as one key, then one key per coordinate character.
// Consume releases and unsupported modifiers too, even during mode transitions.
export function mouseInput(handle: (pointer: Pointer) => void) {
  let report: string | undefined
  return (sequence?: string) => {
    if (sequence === '\x1b[<') {
      report = ''
      return true
    }
    if (report === undefined) return false
    if (sequence && /^[0-9;]$/.test(sequence)) {
      if (report.length < 18) report += sequence
      return true
    }
    const match = /^(0|64|65);(\d{1,6});(\d{1,6})$/.exec(report)
    report = undefined
    if (sequence === 'M' && match) {
      const [, button, x, y] = match
      handle({ x: Number(x), y: Number(y), wheel: button === '64' ? -1 : button === '65' ? 1 : 0 })
    }
    return sequence === 'M' || sequence === 'm'
  }
}

export async function restoreInput(input: Input, raw: boolean, pause = true) {
  if (pause) {
    input.pause()
    // Windows can keep a console read pending if line buffering returns before pause settles.
    if (input === process.stdin && process.platform === 'win32')
      await new Promise<void>((resolve) => setImmediate(resolve))
  }
  input.setRawMode(raw)
}
