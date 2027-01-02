import { lineFrames, RpcError, stdioRpc, type ServerMessage } from '../stdio.ts'
import type { McpOptions } from './index.ts'

export function stdio(
  config: Extract<McpOptions, { program: string }>,
  receive?: ServerMessage,
  env?: NodeJS.ProcessEnv,
) {
  return stdioRpc(
    config,
    {
      label: 'MCP',
      receive,
      encode: (json) => json + '\n',
      cancel: (id) => ({ method: 'notifications/cancelled', params: { requestId: id } }),
      decoder(emit) {
        const lines = lineFrames(() => {
          throw new RpcError('MCP response exceeds 1 MiB')
        })
        return (chunk) => {
          for (const line of lines(chunk)) emit(line!)
        }
      },
    },
    env,
  )
}
