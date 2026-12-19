import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { RpcError, maxBytes, reverse, type ServerMessage, stdioConfig } from '../stdio.ts'
import { oauth, type Credential } from './oauth.ts'

function safeEndpoint(value: string) {
  const url = URL.parse(value)
  return (
    !!url &&
    !/[?#\\\s]/.test(value) &&
    !url.username &&
    !url.password &&
    (url.protocol === 'https:' ||
      (url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)))
  )
}

export const httpConfig = z.strictObject({
  url: z
    .string()
    .max(2048)
    .refine(safeEndpoint, 'Use HTTPS or a loopback URL without credentials or query'),
  timeoutMs: stdioConfig.shape.timeoutMs,
  auth: z.union([z.literal('bearer'), oauth]).optional(),
})
const envelope = z.object({
  jsonrpc: z.literal('2.0'),
  id: z.union([z.int(), z.string().max(1024)]).optional(),
  method: z.string().min(1).optional(),
  result: z.unknown().optional(),
  error: z.object({ code: z.int() }).optional(),
})

// A cursor belongs to one response only. One byte budget and deadline span all resumes.
async function* messages(
  response: Response,
  signal: AbortSignal,
  resume: (cursor: string) => Promise<Response>,
) {
  let remaining = maxBytes
  let cursor = ''
  let retry = 500
  for (let attempt = 0; ; attempt++) {
    const mime = response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase()
    const json = !attempt && mime === 'application/json'
    if (!response.body || (!json && mime !== 'text/event-stream')) {
      await response.body?.cancel()
      throw Error('Invalid MCP content type')
    }
    const decoder = new TextDecoder('utf8', { fatal: true })
    const reader = response.body.getReader()
    let pending = ''
    try {
      while (true) {
        // Only a transport interruption or EOF permits a GET, never a protocol error.
        const part = await reader.read().catch(() => undefined)
        signal.throwIfAborted()
        if (!part || part.done) {
          if (part && json) yield pending + decoder.decode()
          break
        }
        remaining -= part.value.byteLength
        if (remaining < 0) throw Error('MCP response exceeds 1 MiB')
        pending += decoder.decode(part.value, { stream: true })
        if (json) continue
        const blocks = pending.split(/\r\n\r\n|\n\n|\r\r/)
        pending = blocks.pop()!
        for (const block of blocks) {
          const data: string[] = []
          for (const line of block.split(/\r\n?|\n/)) {
            const field = line.split(':', 1)[0]!
            const value = line.slice(field.length + 1).replace(/^ /, '')
            if (field === 'data') data.push(value)
            if (field === 'id') cursor = /^[!-~]{1,1024}$/.test(value) ? value : ''
            if (field === 'retry' && /^\d+$/.test(value)) retry = Math.min(Number(value), 300000)
          }
          const text = data.join('\n')
          if (text) yield text
        }
      }
    } finally {
      await reader.cancel().catch(() => {})
    }
    if (!cursor || attempt >= 3) throw Error('Interrupted MCP response')
    await delay(retry, undefined, { signal })
    response = await resume(cursor)
  }
}

function message(data: string, redact: (s: string) => string) {
  try {
    return envelope.parse(
      JSON.parse(data, (key, value) => {
        if (redact(key) !== key) throw Error('Invalid MCP key')
        return typeof value === 'string' ? redact(value) : value
      }),
    )
  } catch {
    throw Error('Malformed MCP JSON')
  }
}

// One logical request per POST. Never retry side effects on a lost session.
export function streamable(
  { url, timeoutMs = 30000 }: z.infer<typeof httpConfig>,
  credential?: Credential,
  receive?: ServerMessage,
) {
  const stop = new AbortController()
  let session: string | undefined
  let protocol: string | undefined
  let serial = 0
  const headers = (token?: string) => ({
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    ...(token ? { Authorization: 'Bearer ' + token } : {}),
    ...(protocol ? { 'MCP-Protocol-Version': protocol } : {}),
    ...(session ? { 'Mcp-Session-Id': session } : {}),
  })
  const redact = (s: string, token?: string) => {
    if (token) s = s.replaceAll(token, '[redacted]')
    if (session && session.length > 8) s = s.replaceAll(session, '[redacted]')
    return s
  }
  function deadline(parent?: AbortSignal, limit = timeoutMs) {
    const signals = [stop.signal, AbortSignal.timeout(Math.min(limit, timeoutMs))]
    if (parent) signals.push(parent)
    return AbortSignal.any(signals)
  }
  function access(signal: AbortSignal) {
    return typeof credential === 'object' ? credential.get(signal) : credential
  }
  async function send(packet: object | string, signal: AbortSignal, token?: string) {
    const resume = typeof packet === 'string'
    const body = resume ? undefined : JSON.stringify({ jsonrpc: '2.0', ...packet })
    if (body && Buffer.byteLength(body) > maxBytes) throw Error('MCP input exceeds 1 MiB')
    signal.throwIfAborted()
    const response = await fetch(url, {
      method: resume ? 'GET' : 'POST',
      headers: resume
        ? { ...headers(token), Accept: 'text/event-stream', 'Last-Event-ID': packet }
        : headers(token),
      body,
      redirect: 'error',
      signal,
    })
    if (!response.ok) {
      // Invalidate for the next logical request, never replay a tool call.
      if (response.status === 401 && typeof credential === 'object') credential.invalidate(token)
      await response.body?.cancel()
      throw Error(
        'MCP HTTP ' + response.status + (response.status === 404 ? ' · 请使用 /mcp 重连' : ''),
      )
    }
    return response
  }
  async function notify(packet: object, signal: AbortSignal, token?: string) {
    const res = await send(packet, signal, token)
    await res.body?.cancel()
    if (res.status !== 202) throw Error('Invalid MCP notification response')
  }
  return {
    async request(method: string, params?: object, parent?: AbortSignal, limit?: number) {
      const id = ++serial
      const signal = deadline(parent, limit)
      const token = await access(signal)
      const response = await send({ method, params, id }, signal, token)
      if (method === 'initialize') {
        const value = response.headers.get('mcp-session-id')
        if (value !== null && !/^[!-~]{1,1024}$/.test(value)) {
          await response.body?.cancel()
          throw Error('Invalid MCP session id')
        }
        session = value ?? undefined
      }
      let answered = 0
      for await (const data of messages(response, signal, (cursor) =>
        send(cursor, signal, token),
      )) {
        const packet = message(data, (s) => redact(s, token))
        if (packet.method) {
          const reply = reverse(packet.method, packet.id, receive)
          if (reply) {
            if (++answered > 32) throw Error('MCP server request limit reached')
            await notify(reply, signal, token)
          }
          continue
        }
        const { result, error } = packet
        if (packet.id !== id) throw Error('Mismatched MCP response')
        if (error) throw new RpcError('MCP error ' + error.code, { cause: error.code })
        if (result === undefined) throw Error('Empty MCP response')
        return result
      }
      throw Error('Interrupted MCP response')
    },
    async initialized(version: string, parent?: AbortSignal) {
      protocol = version
      const signal = deadline(parent)
      await notify({ method: 'notifications/initialized' }, signal, await access(signal))
    },
    async close() {
      stop.abort()
      const token = typeof credential === 'object' ? await credential.closing() : credential
      if (!session) return
      try {
        const res = await fetch(url, {
          method: 'DELETE',
          headers: headers(token),
          redirect: 'error',
          signal: AbortSignal.timeout(2000),
        })
        await res.body?.cancel()
      } catch {
        /* Best effort when a remote service is unavailable. */
      }
    },
  }
}
