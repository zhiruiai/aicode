import { maxBytes, RpcError, stdioRpc, type ServerMessage } from '../stdio.ts'
import type { McpOptions } from './index.ts'

export function stdio(config: Extract<McpOptions, { program: string }>, receive: ServerMessage) {
  return stdioRpc(config, {
    label: 'MCP',
    receive,
    encode: (json) => json + '\n',
    cancel: (id) => ({ method: 'notifications/cancelled', params: { requestId: id } }),
    decoder(emit) {
      const frame = Buffer.allocUnsafe(maxBytes)
      let length = 0
      return (chunk) => {
        for (let offset = 0; offset < chunk.length;) {
          const newline = chunk.indexOf(10, offset)
          const end = newline === -1 ? chunk.length : newline
          if (length + end - offset > maxBytes) throw new RpcError('MCP response exceeds 1 MiB')
          length += chunk.copy(frame, length, offset, end)
          if (newline === -1) return
          emit(frame.subarray(0, length))
          length = 0
          offset = end + 1
        }
      }
    },
  })
}
