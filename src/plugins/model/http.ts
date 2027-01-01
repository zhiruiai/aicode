import { setTimeout as delay } from 'node:timers/promises'
import {
  IncompleteResponse,
  type Message,
  type Model,
  type ModelRequest,
  type ModelResponse,
} from '../../contracts.ts'
import { validate } from './config.ts'
import { effort, wireProvider } from './thinking.ts'

export interface HttpOptions {
  baseURL: string
  model: string
  thinking?: string
  apiKey?: string
  stream?: boolean
  timeoutMs?: number
  fetch?: typeof globalThis.fetch
}

export const blockMarker = 'anthropic:'

// Keep small SSE frames out of compression buffers. Some compatible
// endpoints still return a single JSON document for streamed requests.
export function modelHeaders(stream: boolean) {
  const headers = new Headers({ 'content-type': 'application/json' })
  if (stream) {
    headers.set('accept', 'text/event-stream, application/json')
    headers.set('accept-encoding', 'identity')
  }
  return headers
}

export function userContent(
  message: Extract<Message, { role: 'user' | 'system' }>,
  protocol: 'messages' | 'chat',
) {
  const { content, images = [], audio } = message
  if (message.role !== 'user' || (!images.length && !audio)) return content
  if (audio && protocol !== 'chat')
    throw Error('Audio requires a compatible Chat Completions model')
  return [
    ...(content ? [{ type: 'text', text: content }] : []),
    ...(audio
      ? [
          {
            type: 'input_audio',
            input_audio: {
              data: audio.data,
              format: audio.mimeType === 'audio/wav' ? 'wav' : 'mp3',
            },
          },
        ]
      : []),
    ...images.map(({ mimeType, data }) =>
      protocol === 'messages'
        ? { type: 'image', source: { type: 'base64', media_type: mimeType, data } }
        : { type: 'image_url', image_url: { url: `data:${mimeType};base64,${data}` } },
    ),
  ]
}
export function isStream(response: Response) {
  return response.headers.get('content-type')?.toLowerCase().includes('text/event-stream') ?? false
}

export function decode(data: string): unknown {
  try {
    return JSON.parse(data)
  } catch {
    throw new Error('Invalid JSON from model')
  }
}

function frame(data: string) {
  const value = decode(data)
  if (value && typeof value === 'object' && 'error' in value && value.error) {
    const error = value.error
    if (typeof error === 'object') {
      const overflow = (code: unknown) =>
        code === 'context_length_exceeded' || code === 'model_context_window_exceeded'
      if (
        ('code' in error && overflow(error.code)) ||
        ('type' in error && overflow(error.type)) ||
        ('type' in error &&
          error.type === 'invalid_request_error' &&
          'message' in error &&
          typeof error.message === 'string' &&
          /^prompt is too long\b/i.test(error.message))
      )
        throw new IncompleteResponse('model_context_window_exceeded')
    }
    throw new Error('Model API error')
  }
  return value
}

/** Chat streams end with [DONE]. Messages consumers stop at message_stop. */
export async function* frames(
  response: Response,
  signal: AbortSignal,
  limit = 16 * 1024 * 1024,
): AsyncGenerator<unknown> {
  signal.throwIfAborted()
  if (!response.body) throw new IncompleteResponse('interrupted')
  const sse = isStream(response)
  let pending = ''
  for await (const chunk of response.body.pipeThrough(
    new TextDecoderStream('utf-8', { fatal: true }),
    { signal },
  )) {
    pending += chunk
    if (pending.length > limit) throw new Error('Model frame too large')
    if (!sse || !chunk.includes('\n')) continue
    const blocks = pending.split(/\r?\n\r?\n/)
    pending = blocks.pop() ?? ''
    for (const block of blocks) {
      signal.throwIfAborted()
      const data =
        block.startsWith('data:') && !block.includes('\n')
          ? block.slice(5).trimStart()
          : block
              .split(/\r?\n/)
              .filter((line) => line.startsWith('data:'))
              .map((line) => line.slice(5).trimStart())
              .join('\n')
      if (!data) continue
      if (data.trim() === '[DONE]') return
      yield frame(data)
    }
  }
  signal.throwIfAborted()
  if (!sse) yield frame(pending)
  else if (!/^data:\s*\[DONE\]\s*$/.test(pending)) throw new IncompleteResponse('interrupted')
}

async function firstFrame(response: Response, signal: AbortSignal, limit: number) {
  for await (const data of frames(response, signal, limit)) return data
  throw Error('Empty model response')
}

// Management and OAuth requests are never replayed. Limit the decoded response
// before parsing, and never propagate remote error bodies.
export async function jsonOnce(
  fetch: typeof globalThis.fetch,
  url: string,
  init: RequestInit & { signal: AbortSignal },
) {
  const { signal } = init
  signal.throwIfAborted()
  const response = await fetch(url, { ...init, credentials: 'omit', redirect: 'error' }).catch(
    () => {
      signal.throwIfAborted()
      throw Error('Model network request failed')
    },
  )
  if (!response.ok || isStream(response)) {
    await response.body?.cancel()
    throw Error('Unexpected model HTTP response ' + response.status)
  }
  return firstFrame(response, signal, 1024 * 1024)
}

export function retryAfterMs(headers: Headers) {
  const after = headers.get('retry-after')
  if (!after) return
  const ms = /^\d+$/.test(after) ? Number(after) * 1000 : Date.parse(after) - Date.now()
  return Number.isFinite(ms) ? Math.max(0, ms) : undefined
}

async function backoff(response: Response, signal: AbortSignal, wait: number) {
  const { status } = response
  if (status === 400 || status === 422) {
    // Keep only the typed failure. Never echo the provider's body or retry a generic 4xx.
    try {
      await firstFrame(response, signal, 16384)
    } catch (error) {
      signal.throwIfAborted()
      if (error instanceof IncompleteResponse) throw error
    }
  } else await response.body?.cancel()
  if (![408, 429, 500, 502, 503, 504, 529].includes(status)) return
  return retryAfterMs(response.headers) ?? wait
}

// Retrying after an SSE delta could duplicate visible output or a tool invocation.
async function send(
  post: () => Promise<Response>,
  signal: AbortSignal,
  read: (response: Response) => Promise<ModelResponse>,
  { retry, retryBudget }: ModelRequest,
) {
  const maxAttempts = Math.min(2, retryBudget?.remaining ?? 2)
  let attempt = 0
  let success = false
  let finalError = 'Model request failed'
  try {
    for (;;) {
      signal.throwIfAborted()
      const response = await post().catch((error: unknown) => {
        signal.throwIfAborted()
        if (!(error instanceof TypeError)) throw error
      })
      if (response?.ok) {
        const result = await read(response).catch((error: unknown) => {
          signal.throwIfAborted()
          const cause = error instanceof TypeError && error.cause
          if (
            cause instanceof Error &&
            ['ECONNRESET', 'UND_ERR_SOCKET', 'ETIMEDOUT'].includes(
              (cause as NodeJS.ErrnoException).code ?? '',
            )
          )
            throw new IncompleteResponse('interrupted')
          throw error
        })
        success = true
        return result
      }
      const wait = 300 * 2 ** attempt
      const delayMs = response ? await backoff(response, signal, wait) : wait
      const errorMessage = response
        ? 'Model HTTP ' + response.status
        : 'Model network request failed'
      if (
        attempt >= maxAttempts ||
        retry?.enabled === false ||
        delayMs === undefined ||
        delayMs > 30000
      ) {
        finalError = errorMessage
        throw Error(errorMessage)
      }
      attempt++
      const cancel = new AbortController()
      retry?.onStart?.({ attempt, maxAttempts, delayMs, errorMessage }, () => cancel.abort())
      finalError = 'Retry cancelled'
      await delay(delayMs, undefined, { signal: AbortSignal.any([signal, cancel.signal]) })
      signal.throwIfAborted()
      finalError = errorMessage
      retryBudget?.dispatch(errorMessage)
    }
  } finally {
    if (attempt) retry?.onEnd?.({ attempt, success, ...(!success && { finalError }) })
  }
}

interface Protocol {
  path: string
  version?: string
  encode(request: ModelRequest, hostname: string): object
  read(response: Response, request: ModelRequest, signal: AbortSignal): Promise<ModelResponse>
}

export function httpModel(options: HttpOptions, protocol: Protocol): Model {
  const endpoint = validate(options)
  const prefix = endpoint.pathname.replace(/\/+$/, '') || (protocol.version ? '/v1' : '')
  endpoint.pathname = prefix + protocol.path
  const { fetch = globalThis.fetch, stream = true, model, apiKey, timeoutMs = 300_000 } = options
  const headers = modelHeaders(stream)
  const provider = wireProvider(endpoint, !!protocol.version)
  const thinking = effort(provider, model, options.thinking)
  if (protocol.version) {
    headers.set('anthropic-version', protocol.version)
    if (apiKey) headers.set('x-api-key', apiKey)
  } else if (apiKey) headers.set('authorization', 'Bearer ' + apiKey)
  return {
    async complete(request) {
      request.signal.throwIfAborted()
      if (!Number.isSafeInteger(request.maxTokens) || request.maxTokens < 1)
        throw new RangeError('Invalid maxTokens')
      if (!request.messages.length) throw new Error('Expected at least one message')
      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(timeoutMs)])
      const body = JSON.stringify({
        model,
        stream,
        ...thinking,
        ...protocol.encode(request, endpoint.hostname),
      })
      return send(
        () =>
          fetch(endpoint, {
            method: 'POST',
            signal,
            redirect: 'error',
            headers,
            body,
          }),
        signal,
        (response) => {
          request.onResponse?.()
          return protocol.read(response, request, signal)
        },
        request,
      )
    },
  }
}
