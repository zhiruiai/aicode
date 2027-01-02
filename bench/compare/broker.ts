import { randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { z } from 'zod'
import { frames, modelHeaders, retryAfterMs } from '../../src/plugins/model/http.ts'
import { effort, wireProvider } from '../../src/plugins/model/thinking.ts'
import { limit } from '../eval/runner.ts'
import { maxOutput } from './options.ts'

export type Target = {
  url: string
  key: string
  model: string
  thinking?: string
  maxRequests?: number
}
export const requestLimit = z.int().min(1).max(limit).default(limit)
const tokens = z.int().nonnegative()
// Older logs only include input and output.
export const requestUsage = z
  .object({
    input: tokens,
    output: tokens,
    ms: tokens.optional(),
    headersMs: tokens.optional(),
    firstFrameMs: tokens.optional(),
    firstDeltaMs: tokens.optional(),
    firstToolMs: tokens.optional(),
    probeOnlyAfterEdit: z.literal(true).optional(),
    textChars: tokens.optional(),
    reasoningTokens: tokens.optional(),
    truncated: z.literal(true).optional(),
  })
  .refine((u) => u.reasoningTokens === undefined || u.reasoningTokens <= u.output)
  .refine(
    (u) =>
      u.headersMs === undefined || u.headersMs <= (u.firstFrameMs ?? u.firstDeltaMs ?? u.ms ?? -1),
  )
  .refine((u) => u.firstFrameMs === undefined || u.firstFrameMs <= (u.firstDeltaMs ?? u.ms ?? -1))
  .refine((u) => u.firstDeltaMs === undefined || (u.ms !== undefined && u.firstDeltaMs <= u.ms))
  .refine(
    (u) =>
      u.firstToolMs === undefined ||
      (u.firstDeltaMs !== undefined && u.firstDeltaMs <= u.firstToolMs && u.firstToolMs <= u.ms!),
  )
const part = z.object({
  content: z.string().nullish(),
  tool_calls: z
    .array(z.object({ function: z.object({ name: z.string().nullish() }).optional() }))
    .nullish()
    .catch(undefined),
})
const frame = z.object({
  usage: z
    .object({
      prompt_tokens: tokens,
      completion_tokens: tokens,
      total_tokens: tokens.nullish(),
      completion_tokens_details: z.object({ reasoning_tokens: tokens }).optional().catch(undefined),
    })
    .nullish(),
  choices: z.array(
    z.object({
      finish_reason: z.string().nullish(),
      delta: part.optional(),
      message: part.optional(),
    }),
  ),
})

// Each run gets one loopback endpoint. The child never sees the upstream key.
// Count at dispatch (including failures), not after successful completions.
export async function broker(
  target: Target,
  signal: AbortSignal,
  send: typeof fetch = fetch,
  {
    onAnswer,
    schema,
    beforeRequest,
  }: {
    onAnswer?: (text: string) => void
    schema?: object
    beforeRequest?: (previous: number) => Promise<void>
  } = {},
) {
  const maxRequests = requestLimit.parse(target.maxRequests)
  // Only the host can select the common reasoning level for both clients.
  const provider = wireProvider(new URL(target.url), false)
  const thinking = effort(provider, target.model, target.thinking)
  const token = randomBytes(32).toString('hex')
  const stats = { requests: 0, denied: 0, input: 0, output: 0, unmetered: 0, answered: false }
  const usageByRequest: (z.infer<typeof requestUsage> | null)[] = []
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
      if (signal.aborted || stats.requests >= maxRequests) {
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
      if (beforeRequest) await beforeRequest(index)
      const headers = modelHeaders(stream)
      headers.set('authorization', 'Bearer ' + target.key)
      const started = performance.now()
      const response = await send(target.url.replace(/\/$/, '') + '/chat/completions', {
        method: 'POST',
        signal,
        redirect: 'error',
        headers,
        body: payload,
      })
      const headersMs = Math.round(performance.now() - started)
      if (!response.ok) {
        await response.body?.cancel()
        // Preserve provider backoff without forwarding arbitrary headers or error bodies.
        const wait = retryAfterMs(response.headers)
        if (wait !== undefined) res.setHeader('retry-after', Math.ceil(wait / 1000))
        return reject(response.status)
      }
      // Time the upstream stream as it arrives. Keep forwarding gated on the
      // complete body so no partial response or credential reaches either client.
      const bodyText = response
        .clone()
        .text()
        .catch(() => undefined)
      const type = response.headers.get('content-type') ?? 'application/json'
      let usage
      let firstFrameMs
      let firstDeltaMs
      let firstToolMs
      let stop = false
      let truncated = false
      let content = ''
      for await (const data of frames(response, signal)) {
        // A role-only frame proves the stream has started, not that the user has an answer.
        firstFrameMs ??= Math.round(performance.now() - started)
        const item = frame.parse(data)
        usage = item.usage ?? usage
        const choice = item.choices[0]
        if (choice?.finish_reason === 'stop') stop = true
        if (choice?.finish_reason === 'length' || choice?.finish_reason === 'max_tokens')
          truncated = true
        const delta = choice?.message ?? choice?.delta
        if (delta?.tool_calls?.some((t) => t.function?.name?.trim()))
          firstToolMs ??= Math.round(performance.now() - started)
        if (delta?.content?.trim() || firstToolMs !== undefined)
          firstDeltaMs ??= firstToolMs ?? Math.round(performance.now() - started)
        content += delta?.content ?? ''
      }
      const raw = await bodyText
      const ms = Math.round(performance.now() - started)
      if (raw === undefined || (target.key && raw.includes(target.key))) return reject(502)
      if (
        usage &&
        (usage.total_tokens == null ||
          usage.total_tokens === usage.prompt_tokens + usage.completion_tokens)
      ) {
        const reasoningTokens = usage.completion_tokens_details?.reasoning_tokens
        usageByRequest[index] = {
          input: usage.prompt_tokens,
          output: usage.completion_tokens,
          ...(truncated && { truncated: true as const }),
          ms,
          headersMs,
          firstFrameMs,
          ...(firstDeltaMs !== undefined && { firstDeltaMs }),
          ...(firstToolMs !== undefined && { firstToolMs }),
          textChars: content.length,
          ...(reasoningTokens !== undefined &&
            reasoningTokens <= usage.completion_tokens && {
              reasoningTokens,
            }),
        }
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
    maxRequests,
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
