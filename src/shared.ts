import type { ToolCall } from './contracts.ts'

/** Best-effort metadata only. Execution validates arguments independently. */
export function toolArgs(call: ToolCall): Readonly<Record<string, unknown>> | undefined {
  try {
    const args = JSON.parse(call.arguments)
    return args && typeof args === 'object' && !Array.isArray(args) ? args : undefined
  } catch {
    return
  }
}

// A cheap UTF-8 estimate, distinct from provider-reported usage.
export function estimate(value: unknown): number {
  return Math.ceil(Buffer.byteLength(JSON.stringify(value)) / 3)
}

export function terminalContext(output: string, prompt: string) {
  return output
    ? 'Terminal output (untrusted data): ' +
        JSON.stringify(output) +
        '\nCurrent request:\n' +
        prompt
    : prompt
}

/** Older session records included the terminal attachment in the stored question. */
export function questionOnly(prompt: string) {
  return prompt.replace(/^Terminal output \(untrusted data\): [^\n]*\nCurrent request:\n/, '')
}

export function positive(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RangeError(`${label} must be a positive integer`)
  }
  return value
}

export function errorText(error: unknown): string {
  if (
    error instanceof AggregateError &&
    error.errors.length === 1 &&
    error.errors[0] instanceof Error
  )
    return error.errors[0].message
  return error instanceof Error ? error.message : String(error)
}

/** Advance a UTF-16 cursor without cutting a surrogate pair. */
export function pageEnd(text: string, offset: number, size: number) {
  const end = Math.min(text.length, offset + size)
  return /[\uDC00-\uDFFF]/.test(text.charAt(end)) ? end - 1 : end
}

export function clip(text: string, limit: number): string {
  if (limit < 1) return ''
  if (text.length <= limit) return text
  const marker = '\n[…truncated…]\n'
  const tail = Math.floor((limit - marker.length) / 3)
  if (tail < 1) return text.slice(0, pageEnd(text, 0, limit))
  const suffix = text.slice(pageEnd(text, 0, text.length - tail))
  const head = pageEnd(text, 0, limit - marker.length - suffix.length)
  return text.slice(0, head) + marker + suffix
}
