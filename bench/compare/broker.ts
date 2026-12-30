import { randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { z } from 'zod'
import { frames } from '../../src/plugins/model/http.ts'
import { effort, wireProvider } from '../../src/plugins/model/thinking.ts'
import { limit } from '../eval/runner.ts'
import { maxOutput } from './options.ts'

export type Target = { url: string; key: string; model: string; thinking?: string }
const tokens = z.int().nonnegative()
const frame = z.object({
  usage: z
    .object({ prompt_tokens: tokens, completion_tokens: tokens, total_tokens: tokens.nullish() })
    .nullish(),
  choices: z.array(
    z.object({
      finish_reason: z.string().nullish(),
      delta: z.object({ content: z.string().nullish() }).optional(),
      message: z.object({ content: z.string().nullish() }).optional(),
    }),
  ),
})

// Each run gets one loopback endpoint. The child never sees the upstream key.
// Count at dispatch (including failures), not after successful completions.
export async function broker(
  target: Target,
  signal: AbortSignal,
  send: typeof fetch = fetch,
  onAnswer?: (text: string) => void,
  schema?: object,
) {
  // Only the host can select the common reasoning level for both clients.
  const provider = wireProvider(new URL(target.url), false)
  const thinking = effort(provider, target.model, target.thinking)
  const token = randomBytes(32).toString('hex')
  const stats = { requests: 0, denied: 0, input: 0, output: 0, unmetered: 0, answered: false }
  const usageByRequest: ({ input: number; output: number } | null)[] = []
  const server = createServer(async (req, res) => {
    const reject = (status: number) =>
      res
        .writeHead(status, { 'content-type': 'application/json' })
        .end('{"error":{"message":"Request rejected"}}')
    if (
      req.method !== 'POST' ||
      req.url !== '/v1/chat/completions' ||
      req.headers.authorization !== 'Bearer ' + token
    )
      return reject(403)
    try {
      let size = 0
      const chunks: Buffer[] = []
      for await (const part of req) {
        size += part.length
        if (size > 1024 * 1024) return reject(413)
        chunks.push(part)
      }
      const body = JSON.parse(Buffer.concat(chunks).toString())
      if (body.model !== target.model || !Array.isArray(body.messages) || body.messages.length < 1)
        return reject(400)
      if (signal.aborted || stats.requests >= limit) {
        stats.denied++
        return reject(403)
      }
      const stream = body.stream === true
      const cap = body.max_tokens ?? body.max_completion_tokens ?? maxOutput
      if (!Number.isSafeInteger(cap) || cap < 1) return reject(400)
      const payload = JSON.stringify({
        model: target.model,
        ...thinking,
        messages: body.messages,
        tools: body.tools,
        tool_choice: body.tool_choice,
        response_format: schema && {
          type: 'json_schema',
          json_schema: { name: 'Revision', schema },
        },
        max_tokens: Math.min(cap, maxOutput),
        stream,
        stream_options: stream ? { include_usage: true } : undefined,
      })
      const index = stats.requests++
      usageByRequest.push(null)
      stats.unmetered++
      stats.answered = false
      const response = await send(target.url.replace(/\/$/, '') + '/chat/completions', {
        method: 'POST',
        signal,
        redirect: 'error',
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + target.key },
        body: payload,
      })
      if (!response.ok) {
        await response.body?.cancel()
        return reject(response.status)
      }
      const raw = await response.text()
      if (target.key && raw.includes(target.key)) return reject(502)
      const type = response.headers.get('content-type') ?? 'application/json'
      let usage
      let stop = false
      let content = ''
      for await (const data of frames(
        new Response(raw, { headers: { 'content-type': type } }),
        signal,
      )) {
        const item = frame.parse(data)
        usage = item.usage ?? usage
        const choice = item.choices[0]
        if (choice?.finish_reason === 'stop') stop = true
        content += choice?.message?.content ?? choice?.delta?.content ?? ''
      }
      if (
        usage &&
        (usage.total_tokens == null ||
          usage.total_tokens === usage.prompt_tokens + usage.completion_tokens)
      ) {
        usageByRequest[index] = { input: usage.prompt_tokens, output: usage.completion_tokens }
        stats.input += usage.prompt_tokens
        stats.output += usage.completion_tokens
        stats.unmetered--
      }
      stats.answered = stop && !!content.trim()
      if (stats.answered) onAnswer?.(content)
      return res.writeHead(200, { 'content-type': type }).end(raw)
    } catch {
      return reject(502)
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw Error('No endpoint')
  return {
    url: 'http://127.0.0.1:' + address.port + '/v1',
    token,
    stats,
    usageByRequest,
    async [Symbol.asyncDispose]() {
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      })
    },
  }
}
