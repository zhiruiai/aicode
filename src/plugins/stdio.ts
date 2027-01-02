import { spawn } from 'node:child_process'
import { addAbortListener } from 'node:events'
import { z } from 'zod'
import { environment, nodeScript, terminate } from './command.ts'

export const maxBytes = 1024 * 1024

// Complete lines borrow the input. Only fragmented lines need scratch space.
// RPC skips an oversized line through LF or EOF. MCP fails on the first excess byte.
export function lineFrames(onOverflow?: () => never) {
  let scratch: Buffer | undefined
  let size = 0
  const buffered = () => (size > maxBytes ? undefined : scratch?.subarray(0, size))
  return function* (chunk?: Buffer) {
    if (!chunk) {
      if (size) yield buffered()
      return
    }
    for (let start = 0; start < chunk.length;) {
      const lf = chunk.indexOf(10, start)
      const end = lf < 0 ? chunk.length : lf
      if (!size && lf >= 0 && end - start <= maxBytes) yield chunk.subarray(start, lf)
      else {
        if (size + end - start > maxBytes) onOverflow?.()
        else {
          scratch ??= Buffer.allocUnsafe(maxBytes)
          chunk.copy(scratch, size, start, end)
        }
        size += end - start
        if (lf < 0) return
        yield buffered()
        size = 0
      }
      start = lf + 1
    }
  }
}

export const stdioConfig = z.strictObject({
  program: z.string().min(1),
  args: z.array(z.string()).optional(),
  timeoutMs: z.int().min(1).max(300000).optional(),
})

interface Protocol {
  label: string
  receive?: ServerMessage
  encode(json: string): string
  decoder(emit: (body: Buffer) => void): (chunk: Buffer) => void
  cancel(id: number): object
}
const envelope = z.object({
  jsonrpc: z.literal('2.0'),
  id: z.union([z.string(), z.int()]).nullish(),
  method: z.string().optional(),
  result: z.unknown().optional(),
  error: z.object({ code: z.int(), message: z.string() }).optional(),
})

export class RpcError extends Error {}

export type ServerMessage = (method: string, request: boolean) => object | undefined

// Requests and notifications can arrive between replies to our own calls.
export function reverse(method: string, id?: string | number | null, receive?: ServerMessage) {
  const result = method === 'ping' ? {} : receive?.(method, id != null)
  if (id == null) return
  return result ? { id, result } : { id, error: { code: -32601, message: 'Method unavailable' } }
}

export function stdioRpc(
  { program, args = [], root, timeoutMs = 30000 }: z.infer<typeof stdioConfig> & { root: string },
  protocol: Protocol,
  env = environment(),
) {
  const { label } = protocol
  const script = nodeScript(program)
  const child = spawn(script ? process.execPath : program, script ? [script, ...args] : args, {
    cwd: root,
    env,
    stdio: ['pipe', 'pipe', 'ignore'],
    windowsHide: true,
    detached: process.platform !== 'win32',
  })
  const pending = new Map<number, PromiseWithResolvers<unknown>>()
  let serial = 0
  let failure: Error | undefined
  const closed = Promise.withResolvers<void>()

  function stop(error: Error) {
    if (failure) return
    failure = error
    for (const item of pending.values()) item.reject(error)
    pending.clear()
    child.stdin.end()
    const timer = setTimeout(() => terminate(child), 500)
    closed.promise.then(() => clearTimeout(timer))
  }
  child.once('error', stop)
  child.stdin.on('error', stop)
  child.stdout.on('error', stop)
  child.stdout.once('end', () => stop(new Error(`${label} server closed its output`)))
  child.once('close', () => {
    stop(new Error(`${label} server exited`))
    closed.resolve()
  })

  function send(message: object) {
    if (failure) throw failure
    const line = protocol.encode(JSON.stringify({ jsonrpc: '2.0', ...message }))
    if (Buffer.byteLength(line) + child.stdin.writableLength > maxBytes)
      throw new Error(`${label} input exceeds 1 MiB`)
    child.stdin.write(line)
  }
  function handle(line: string) {
    const { method, id, error, result } = envelope.parse(JSON.parse(line))
    if (method) {
      const reply = reverse(method, id, protocol.receive)
      if (reply) send(reply)
      return
    }
    if (typeof id !== 'number' || !!error === (result !== undefined))
      throw new Error('Invalid response')
    const item = pending.get(id)
    if (!item) return // A cancelled request may still receive a response.
    pending.delete(id)
    if (error)
      item.reject(
        new RpcError(`${label} error ${error.code}: ${error.message.slice(0, 512)}`, {
          cause: error.code,
        }),
      )
    else item.resolve(result)
  }
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const receive = protocol.decoder((body) => handle(decoder.decode(body)))
  child.stdout.on('data', (chunk: Buffer) => {
    if (failure) return
    try {
      receive(chunk)
    } catch (error) {
      stop(error instanceof RpcError ? error : new Error(`Malformed ${label} response`))
    }
  })

  async function request(method: string, params?: object, signal?: AbortSignal, limit = timeoutMs) {
    signal?.throwIfAborted()
    const id = ++serial
    send({ id, method, params })
    const item = Promise.withResolvers<unknown>()
    pending.set(id, item)
    const timeout = AbortSignal.timeout(Math.min(limit, timeoutMs))
    const abort = signal ? AbortSignal.any([signal, timeout]) : timeout
    using _listener = addAbortListener(abort, () => {
      if (!pending.delete(id)) return
      item.reject(abort.reason)
      if (method !== 'initialize') {
        try {
          send(protocol.cancel(id))
        } catch {
          stop(new Error(`${label} cancellation failed`))
        }
      }
    })
    return await item.promise
  }
  return {
    request,
    send,
    close() {
      stop(new Error(`${label} client closed`))
      return closed.promise
    },
  }
}
