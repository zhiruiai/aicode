import { addAbortListener } from 'node:events'
import type { Readable } from 'node:stream'

export async function piped(input: Readable, signal: AbortSignal) {
  signal.throwIfAborted()
  const decoder = new TextDecoder('utf8', { fatal: true })
  let size = 0
  let value = ''
  using _cancel = addAbortListener(signal, () => input.destroy(signal.reason))
  for await (const chunk of input) {
    signal.throwIfAborted()
    size += Buffer.byteLength(chunk)
    if (size > 1024 * 1024) throw RangeError('Piped task exceeds 1 MiB')
    value += decoder.decode(typeof chunk === 'string' ? Buffer.from(chunk) : chunk, {
      stream: true,
    })
  }
  signal.throwIfAborted()
  return value + decoder.decode()
}
