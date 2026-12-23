import { anthropicURL } from './config.ts'
import { z } from 'zod'
import {
  IncompleteResponse,
  type Model,
  type ModelRequest,
  type ModelResponse,
  type Reply,
} from '../../contracts.ts'
import {
  blockMarker,
  decode,
  frames,
  httpModel,
  isStream,
  userContent,
  type HttpOptions,
} from './http.ts'

export type AnthropicOptions = Omit<HttpOptions, 'baseURL'> & { baseURL?: string }

const thinking = z.object({
  type: z.literal('thinking'),
  thinking: z.string(),
  signature: z.string(),
})
const redacted = z.object({ type: z.literal('redacted_thinking'), data: z.string() })
const block = z.discriminatedUnion('type', [
  thinking,
  redacted,
  z.object({ type: z.literal('text'), text: z.string() }),
  z.object({
    type: z.literal('tool_use'),
    id: z.string().min(1),
    name: z.string().min(1),
    input: z.looseObject({}),
  }),
])
const count = z.int().nonnegative()
const usage = z.object({
  input_tokens: count.optional(),
  output_tokens: count.optional(),
  cache_creation_input_tokens: count.nullish(),
  cache_read_input_tokens: count.nullish(),
})

// Keep provider signatures and block order without duplicating text or tool arguments.
const layout = z.array(
  z.union([thinking, redacted, z.object({ text: count }), z.object({ tool: count })]),
)

function argumentsObject(data: string) {
  const value = decode(data)
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Expected object tool arguments')
  return value
}

function assistant(reply: Reply) {
  const calls = reply.calls.map((call) => ({
    type: 'tool_use',
    id: call.id,
    name: call.name,
    input: argumentsObject(call.arguments),
  }))
  if (!reply.reasoning?.startsWith(blockMarker)) {
    return [...(reply.content ? [{ type: 'text', text: reply.content }] : []), ...calls]
  }
  let offset = 0
  return layout.parse(decode(reply.reasoning.slice(blockMarker.length))).map((item) => {
    if ('tool' in item) {
      const call = calls[item.tool]
      if (!call) throw new Error('Missing tool in Messages history')
      return call
    }
    if (!('text' in item)) return item
    const text = reply.content.slice(offset, offset + item.text)
    offset += item.text
    return { type: 'text', text }
  })
}

function encode({ messages, tools, maxTokens, finalAnswerOnly }: ModelRequest, host: string) {
  const turns: object[] = []
  const system: string[] = []
  let results: object[] | undefined
  for (const message of messages) {
    const { role, content } = message
    if (message.role === 'tool') {
      if (!results) {
        results = []
        turns.push({ role: 'user', content: results })
      }
      results.push({
        type: 'tool_result',
        tool_use_id: message.id,
        content,
        is_error: content.startsWith('Error: ') || undefined,
      })
    } else {
      results = undefined
      if (role === 'system') system.push(content)
      else
        turns.push({
          role,
          content:
            message.role === 'assistant' ? assistant(message) : userContent(message, 'messages'),
        })
    }
  }
  return {
    max_tokens: maxTokens,
    system: system.join('\n\n') || undefined,
    messages: turns,
    tool_choice:
      finalAnswerOnly && tools.length && host === 'api.anthropic.com'
        ? { type: 'none' }
        : undefined,
    tools: tools.length
      ? tools.map(({ name, description, parameters }) => ({
          name,
          description,
          input_schema: parameters,
        }))
      : undefined,
  }
}

const message = z.object({
  content: z.array(block),
  stop_reason: z.string().nullish(),
  usage: usage.optional(),
})
const event = z.object({
  type: z.string(),
  index: count.optional(),
  content_block: block.optional(),
  message: message.optional(),
  usage: usage.optional(),
  delta: z
    .object({
      type: z.string().optional(),
      text: z.string().optional(),
      partial_json: z.string().optional(),
      thinking: z.string().optional(),
      signature: z.string().optional(),
      stop_reason: z.string().nullish(),
    })
    .optional(),
})

async function read(
  response: Response,
  { onText, onToolInput, onToolStart, tools }: ModelRequest,
  signal: AbortSignal,
) {
  const result: ModelResponse = { content: '', calls: [] }
  const order: z.infer<typeof layout> = []
  const cost: z.infer<typeof usage> = {}
  function accept(part: z.infer<typeof block>, input = '') {
    if (part.type === 'text') {
      order.push({ text: part.text.length })
      result.content += part.text
    } else if (part.type === 'tool_use') {
      order.push({ tool: result.calls.length })
      result.calls.push({
        id: part.id,
        name: part.name,
        arguments: input || JSON.stringify(part.input),
      })
    } else order.push(part)
  }

  const streaming = isStream(response)
  let started = false,
    stopped = false
  let reason: string | undefined
  let current: z.infer<typeof block> | undefined
  let partial = ''
  const invalid = () => new Error('Invalid Messages stream')
  for await (const raw of frames(response, signal)) {
    if (!raw || typeof raw !== 'object') throw invalid()
    if (!streaming) {
      if ('type' in raw && raw.type !== 'message') throw invalid()
      const body = message.parse(raw)
      Object.assign(cost, body.usage)
      reason = body.stop_reason ?? undefined
      for (const part of body.content) {
        signal.throwIfAborted()
        if (part.type === 'text' && part.text) onText(part.text)
        accept(part)
      }
      stopped = true
      break
    }
    const {
      type,
      index,
      message: head,
      content_block: part,
      delta,
      usage: counts,
    } = event.parse(raw)
    if (type === 'error') throw new Error('Messages API error')
    if (type === 'ping') continue
    if (type === 'message_start') {
      if (started || !head || head.content.length) throw invalid()
      started = true
      Object.assign(cost, head.usage)
      continue
    }
    if (!started) throw invalid()
    if (type === 'message_stop') {
      if (current) throw invalid()
      stopped = true
      break
    }
    if (type === 'message_delta') {
      if (current) throw invalid()
      reason = delta?.stop_reason ?? reason
      Object.assign(cost, counts) // Cumulative, not per-event increments.
      continue
    }
    if (!type.startsWith('content_block_')) continue
    if (index !== order.length || reason) throw invalid()
    if (type === 'content_block_start') {
      if (!part || current) throw invalid()
      current = part
      if (part.type === 'text' && part.text) onText(part.text)
      if (onToolStart && part.type === 'tool_use' && tools.some((t) => t.name === part.name))
        onToolStart({ id: part.id, name: part.name, index: result.calls.length })
    } else if (type === 'content_block_stop') {
      if (!current) throw invalid()
      accept(current, partial)
      current = undefined
      partial = ''
    } else if (type === 'content_block_delta') {
      if (current?.type === 'text' && delta?.type === 'text_delta' && delta.text !== undefined) {
        current.text += delta.text
        if (delta.text) onText(delta.text)
      } else if (
        current?.type === 'tool_use' &&
        delta?.type === 'input_json_delta' &&
        delta.partial_json !== undefined
      ) {
        partial += delta.partial_json
        if (delta.partial_json) onToolInput?.(Buffer.byteLength(delta.partial_json))
      } else if (
        current?.type === 'thinking' &&
        delta?.type === 'thinking_delta' &&
        delta.thinking !== undefined
      )
        current.thinking += delta.thinking
      else if (
        current?.type === 'thinking' &&
        delta?.type === 'signature_delta' &&
        delta.signature !== undefined
      )
        current.signature += delta.signature
      else throw invalid()
    }
  }
  signal.throwIfAborted()
  if (!stopped || !reason) throw new IncompleteResponse('interrupted')
  if (cost.input_tokens !== undefined && cost.output_tokens !== undefined) {
    const cached = cost.cache_read_input_tokens ?? 0
    result.usage = {
      input: cost.input_tokens + cached + (cost.cache_creation_input_tokens ?? 0),
      output: cost.output_tokens,
      cached,
    }
  }
  if (!['tool_use', 'end_turn', 'stop_sequence'].includes(reason)) {
    const label = ['max_tokens', 'refusal', 'pause_turn', 'model_context_window_exceeded'].includes(
      reason,
    )
      ? reason
      : 'unexpected stop'
    const last = order.at(-1)
    throw new IncompleteResponse(label, result.usage, !!last && 'tool' in last)
  }
  if ((reason === 'tool_use') !== result.calls.length > 0)
    throw new Error('Inconsistent Messages tool result')
  for (const call of result.calls) argumentsObject(call.arguments)
  if (order.some((item, index) => 'type' in item || ('text' in item && index > 0)))
    result.reasoning = blockMarker + JSON.stringify(order)
  return result
}

export function anthropicModel(options: AnthropicOptions): Model {
  return httpModel(
    { ...options, baseURL: options.baseURL ?? anthropicURL },
    { path: '/messages', version: '2026-10-21', encode, read },
  )
}
