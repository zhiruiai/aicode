import type { Context } from 'cordis'
import type { ImageAttachment, ToolCall, Usage } from '../../contracts.ts'
import type { Result } from '../agent.ts'
import { redactor } from '../redaction.ts'
import type { Send } from './ui.ts'

export function modelInfo(route: string) {
  const slash = route.indexOf('/')
  const id = route.slice(slash + 1)
  return { provider: route.slice(0, slash), id, name: id }
}
export function tokens({ input, output, cached }: Usage) {
  return {
    input: Math.max(0, input - cached),
    output,
    cacheRead: cached,
    cacheWrite: 0,
    total: input + output,
  }
}
export function user(content: string, images?: readonly ImageAttachment[]) {
  return {
    role: 'user',
    timestamp: Date.now(),
    content: images?.length ? [{ type: 'text', text: content }, ...images] : content,
  }
}
const textBlock = (text: string) => ({ type: 'text', text })
export function assistant(route: string, text: string, usage?: Usage) {
  const { provider, id } = modelInfo(route)
  const counts = usage && tokens(usage)
  return {
    role: 'assistant',
    provider,
    model: id,
    timestamp: Date.now(),
    content: text ? [textBlock(text)] : [],
    stopReason: 'stop',
    usage: counts && { ...counts, totalTokens: counts.total },
  }
}

// AICode owns the run and tool policy. Translate only events from this active turn.
export function events(
  ctx: Context,
  send: Send,
  route: string,
  prompt: string,
  images?: readonly ImageAttachment[],
) {
  const { chunk, mask } = redactor()
  const messages: object[] = []
  let current = assistant(route, '')
  let started = false
  let text = ''
  const pending = new Map<string, string>()
  function args(call: ToolCall) {
    try {
      return JSON.parse(call.arguments, (key, value) =>
        mask(key) !== key ? undefined : typeof value === 'string' ? mask(value) : value,
      )
    } catch {
      return {}
    }
  }
  function message(message: object, open = false) {
    if (!open) send({ type: 'message_start', message })
    messages.push(message)
    send({ type: 'message_end', message })
  }
  function start() {
    if (started) return
    current = assistant(route, '')
    started = true
    send({ type: 'message_start', message: current })
  }
  let queued = ''
  let timer: NodeJS.Timeout | undefined
  function delta(value: string, flush = false) {
    queued += value
    if (!queued) return
    // Bound repeated serialization of cumulative Pi snapshots during token streaming.
    if (text && !flush && queued.length < 2048) {
      timer ??= setTimeout(() => delta('', true), 40)
      return
    }
    clearTimeout(timer)
    timer = undefined
    value = queued
    queued = ''
    start()
    text += value
    const partial = { ...current, content: [textBlock(text)] }
    send({
      type: 'message_update',
      message: partial,
      assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: value, partial },
    })
  }
  function finish(answer?: string, usage?: Usage, extra: object = {}) {
    delta(chunk(), true)
    start()
    if (!text && answer) delta(mask(answer))
    const result = {
      ...assistant(route, answer === undefined ? text : mask(answer), usage),
      timestamp: current.timestamp,
      ...extra,
    }
    message(result, true)
    started = false
    text = ''
    return result
  }
  function nextTurn(extra?: object) {
    delta(chunk(), true)
    if (!started) return
    const result = finish(undefined, undefined, extra)
    send({ type: 'turn_end', message: result, toolResults: [] })
    send({ type: 'turn_start' })
  }
  send({ type: 'agent_start' })
  send({ type: 'turn_start' })
  message(user(mask(prompt), images))
  let last: object = {}
  const release = [
    ctx.on('agent/event', (event) => {
      if (event.type === 'text') delta(chunk(event.text))
      if (event.type === 'step' && event.split) nextTurn({ stopReason: 'length' })
    }),
    ctx.on('agent/calls', (_signal, reply) => {
      const content: object[] = reply.content ? [textBlock(mask(reply.content))] : []
      for (const call of reply.calls) {
        content.push({
          type: 'toolCall',
          id: mask(call.id),
          name: mask(call.name),
          arguments: args(call),
        })
      }
      last = finish(reply.content, undefined, { stopReason: 'toolUse', content })
    }),
    ctx.on('agent/steer', (_signal, update) => {
      nextTurn()
      message(user(mask(update)))
    }),
    ctx.on('tool/start', (call) => {
      pending.set(call.id, call.name)
      send({
        type: 'tool_execution_start',
        toolCallId: mask(call.id),
        toolName: mask(call.name),
        args: args(call),
      })
    }),
    ctx.on('tool/end', (call, outcome) => {
      pending.delete(call.id)
      send({
        type: 'tool_execution_end',
        toolCallId: mask(call.id),
        toolName: mask(call.name),
        isError: !outcome.ok,
        result: { content: [textBlock(mask(outcome.content))] },
      })
    }),
    ctx.on('agent/batch', (_signal, _step, calls, results) => {
      const toolResults = results.map((result, i) => ({
        role: 'toolResult',
        toolCallId: mask(result.id),
        toolName: mask(calls[i]!.name),
        content: [textBlock(mask(result.content))],
        isError: !result.ok,
        timestamp: Date.now(),
      }))
      for (const result of toolResults) message(result)
      send({ type: 'turn_end', message: last, toolResults })
      send({ type: 'turn_start' })
    }),
  ]
  return (result?: Result, aborted = false) => {
    for (const off of release) off()
    for (const [id, name] of pending)
      send({
        type: 'tool_execution_end',
        toolCallId: mask(id),
        toolName: mask(name),
        isError: true,
        result: { content: [textBlock(aborted ? 'Cancelled' : 'Run failed')] },
      })
    const final = result
      ? finish(result.answer, result.usage)
      : finish(undefined, undefined, {
          stopReason: aborted ? 'aborted' : 'error',
          errorMessage: aborted ? 'Cancelled' : 'Run failed',
        })
    send({ type: 'turn_end', message: final, toolResults: [] })
    send({ type: 'agent_end', messages, willRetry: false })
  }
}
