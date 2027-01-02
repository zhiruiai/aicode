import { z } from 'zod'
import { toolArgs } from '../../shared.ts'
import {
  IncompleteResponse,
  type ModelRequest,
  type ModelResponse,
  type Model,
  type Message,
} from '../../contracts.ts'
import { blockMarker, frames, httpModel, isStream, userContent, type HttpOptions } from './http.ts'

export type ChatOptions = HttpOptions

function encode(message: Message, replay: boolean) {
  const { role, content } = message
  if (message.role === 'tool') return { role, content, tool_call_id: message.id }
  if (message.role !== 'assistant') return { role, content: userContent(message, 'chat') }
  return {
    role,
    content,
    reasoning_content:
      replay && !message.reasoning?.startsWith(blockMarker) ? message.reasoning : undefined,
    tool_calls: message.calls.length
      ? message.calls.map(({ id, name, arguments: args }) => ({
          id,
          type: 'function',
          function: { name, arguments: args },
        }))
      : undefined,
  }
}

export function chatModel(options: ChatOptions): Model {
  const stream = options.stream ?? true
  return httpModel(options, {
    path: '/chat/completions',
    encode({ messages, tools, maxTokens, finalAnswerOnly = false }, host) {
      const openAI = host === 'api.openai.com'
      const supportsNone = openAI || host === 'api.deepseek.com'
      // A denied call can leave a result in history with no matching schema.
      const replay =
        !openAI &&
        (tools.length > 0 || (finalAnswerOnly && messages.some((m) => m.role === 'tool')))
      return {
        stream_options: stream ? { include_usage: true } : undefined,
        [openAI ? 'max_completion_tokens' : 'max_tokens']: maxTokens,
        messages: messages.map((m) => encode(m, replay)),
        // Compatible gateways may ignore tool_choice or reject the field.
        // Keep the history but stop offering new calls on the final request.
        tool_choice: finalAnswerOnly && tools.length && supportsNone ? 'none' : undefined,
        tools:
          tools.length && (!finalAnswerOnly || supportsNone)
            ? tools.map(({ name, description, parameters }) => ({
                type: 'function',
                function: { name, description, parameters },
              }))
            : undefined,
      }
    },
    read: readReply,
  })
}

const fragment = z.object({
  content: z.string().nullish(),
  reasoning_content: z.string().nullish(),
  tool_calls: z
    .array(
      z.object({
        index: z.int().min(0).max(127).optional(),
        id: z.string().nullish(),
        function: z.object({ name: z.string().nullish(), arguments: z.string().nullish() }),
      }),
    )
    .max(128)
    .nullish(),
})

const tokens = z.int().nonnegative()
const frame = z.object({
  choices: z.array(
    z.object({
      delta: fragment.optional(),
      message: fragment.optional(),
      finish_reason: z.string().nullish(),
    }),
  ),
  usage: z
    .object({
      prompt_tokens: tokens,
      completion_tokens: tokens,
      prompt_cache_hit_tokens: tokens.nullish(),
      prompt_tokens_details: z.object({ cached_tokens: tokens.nullish() }).nullish(),
    })
    .nullish(),
})

async function readReply(
  response: Response,
  { onText, onToolInput, onToolStart, tools, maxTokens }: ModelRequest,
  signal: AbortSignal,
) {
  const result: ModelResponse = { content: '', calls: [] }
  let finished: string | null | undefined
  let endedInTool = false
  let nextTool = 0
  for await (const raw of frames(response, signal)) {
    const { choices, usage } = frame.parse(raw)
    if (usage) {
      result.usage = {
        input: usage.prompt_tokens,
        output: usage.completion_tokens,
        cached: usage.prompt_cache_hit_tokens ?? usage.prompt_tokens_details?.cached_tokens ?? 0,
      }
    }
    const choice = choices[0]
    if (!choice) continue // OpenAI emits an additional usage-only frame.
    if (finished) throw new Error('Model sent another choice after finish')
    finished = choice.finish_reason
    const delta = choice.delta ?? choice.message
    if (!delta) continue
    if (delta.content) {
      endedInTool = false
      result.content += delta.content
      onText(delta.content)
    }
    if (delta.reasoning_content != null)
      result.reasoning = (result.reasoning ?? '') + delta.reasoning_content
    for (const [position, part] of (delta.tool_calls ?? []).entries()) {
      if (part.function.name || part.function.arguments) endedInTool = true
      const index = part.index ?? position
      const call = (result.calls[index] ??= { id: '', name: '', arguments: '' })
      call.id += part.id ?? ''
      call.name += part.function.name ?? ''
      call.arguments += part.function.arguments ?? ''
      // Names can arrive in pieces and parallel calls can arrive out of order.
      // Leave ambiguous prefixes for the complete, validated response.
      if (onToolStart && choice.delta && (part.id || part.function.name)) {
        while (nextTool < result.calls.length) {
          const head = result.calls[nextTool]
          if (!head?.id || !head.name || !tools.some((t) => t.name === head.name)) break
          if (tools.some((t) => t.name !== head.name && t.name.startsWith(head.name))) break
          onToolStart({ id: head.id, name: head.name, index: nextTool++ })
        }
      }
      if (choice.delta && part.function.arguments)
        onToolInput?.(Buffer.byteLength(part.function.arguments))
    }
  }
  signal.throwIfAborted()
  if (!finished && (result.calls.length || isStream(response)))
    throw new Error('Missing finish reason')
  // OpenAI may send usage after the terminal choice, including a length stop.
  // Even a tool_calls stop can end mid-argument. Reject the whole batch before
  // another call in it can mutate the workspace. Only report a known cap.
  if (finished === 'tool_calls' && result.calls.some((call) => !toolArgs(call)))
    throw new IncompleteResponse(
      result.usage?.output === maxTokens ? 'length' : 'invalid_tool_arguments',
      result.usage,
      endedInTool,
    )
  if (finished && finished !== 'stop' && finished !== 'tool_calls') {
    const known = [
      'length',
      'max_tokens',
      'content_filter',
      'insufficient_system_resource',
      'model_context_window_exceeded',
    ]
    throw new IncompleteResponse(
      known.includes(finished) ? finished : 'unexpected stop',
      result.usage,
      endedInTool,
    )
  }
  if ((finished === 'tool_calls') !== !!result.calls.length)
    throw new Error('Inconsistent tool stop')
  for (const call of result.calls) {
    if (!call) throw new Error('Missing tool call index')
  }
  return result
}
