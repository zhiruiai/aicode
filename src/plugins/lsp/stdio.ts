import { maxBytes, RpcError, stdioRpc } from '../stdio.ts'
import type { LspOptions } from './index.ts'

function contentLength(header: string) {
  const fields = header.split('\r\n').filter((line) => /^content-length:/i.test(line))
  const size = Number(/^content-length:\s*(\d+)$/i.exec(fields[0] ?? '')?.[1])
  if (fields.length !== 1 || !size || /charset=(?!utf-?8\b)/i.test(header))
    throw new Error('Invalid LSP header')
  if (size > maxBytes) throw new RpcError('LSP response exceeds 1 MiB')
  return size
}

export function stdio(config: LspOptions) {
  return stdioRpc(config, {
    label: 'LSP',
    encode: (json) => `Content-Length: ${Buffer.byteLength(json)}\r\n\r\n${json}`,
    cancel: (id) => ({ method: '$/cancelRequest', params: { id } }),
    decoder(emit) {
      // Headers and bodies may be split across chunks or share a chunk with the next frame.
      const frame = Buffer.allocUnsafe(maxBytes)
      let used = 0
      let size = 0
      return (chunk) => {
        for (let offset = 0; offset < chunk.length;) {
          if (!size) {
            if (used >= 8192) throw new Error('Oversized LSP header')
            frame[used++] = chunk.readUInt8(offset++)
            if (used >= 4 && frame.readUInt32BE(used - 4) === 0x0d0a0d0a) {
              size = contentLength(frame.toString('latin1', 0, used))
              used = 0
            }
            continue
          }
          const bytes = chunk.copy(
            frame,
            used,
            offset,
            Math.min(offset + size - used, chunk.length),
          )
          used += bytes
          offset += bytes
          if (used === size) {
            emit(frame.subarray(0, size))
            used = size = 0
          }
        }
      }
    },
  })
}
