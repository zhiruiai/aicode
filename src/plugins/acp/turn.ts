import { randomUUID } from 'node:crypto'
import { addAbortListener } from 'node:events'
import type { Context } from 'cordis'
import { z } from 'zod'
import type { AudioAttachment, ImageAttachment, ToolCall, Usage } from '../../contracts.ts'
import type { ObserveRequest } from '../../meter.ts'
import { clip, toolArgs } from '../../shared.ts'
import { commandSchema } from '../command.ts'
import { fileScope, type Grants } from '../grants.ts'
import { historyMask, redactor } from '../redaction.ts'
import { steeringQueue } from '../rpc.ts'
import { operationPath } from '../sessions/records.ts'
import { maxBytes } from '../stdio.ts'

const selection = z.object({
  outcome: z.object({ outcome: z.literal('selected'), optionId: z.string() }),
})
const once = [
  { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
  { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
]
function kind(name: string) {
  if (name === 'write' || name === 'edit' || name === 'writeBuffer') return 'edit'
  if (name === 'run') return 'execute'
  if (name === 'search' || name === 'web_search' || name === 'list') return 'search'
  return name === 'read' || name === 'readBuffer' ? 'read' : 'other'
}

export function tokenUsage({ input, output, cached }: Usage) {
  return {
    inputTokens: input,
    outputTokens: output,
    totalTokens: input + output,
    cachedReadTokens: cached,
  }
}

// Keep tool names and counters out of the answer and future model context.
// Never forward provider reasoning or partial tool arguments.
function requestProgress(update: (event: object) => void, mask: (value: string) => string) {
  const status = (text: string) =>
    update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text } })
  const charge = (usage?: Usage) =>
    update({
      sessionUpdate: 'session_info_update',
      _meta: { 'aicode/request': usage ? tokenUsage(usage) : null },
    })
  let onText: (() => void) | undefined
  let silenceMs = 1200
  const observe: ObserveRequest = (worker) => {
    if (worker) return { finish: charge } // Workers already have separate activity rows.
    let bytes = 0,
      shown = 0,
      nextAt = 0
    let waiting = false
    let responded = false
    const receiving = '网关已响应，等待正文或工具调用'
    let preview = false
    const showBytes = () => {
      const label = shown ? ' → ' : (waiting || preview ? ' · ' : '') + '接收工具参数 · '
      status(label + bytes + ' B')
      waiting = false
      shown = bytes
      nextAt = performance.now() + 500
    }
    const timer = setTimeout(() => {
      if (bytes && !shown) showBytes()
      else if (!bytes && !preview) {
        waiting = true
        status(responded ? receiving : '等待模型响应')
      }
    }, silenceMs)
    silenceMs = 2500
    onText = () => {
      clearTimeout(timer)
      if (waiting) status(' · 已收到正文\n')
      waiting = false
    }
    return {
      onResponse() {
        if (waiting && !responded) status(' · ' + receiving)
        responded = true
      },
      onToolStart({ index, name }) {
        if (index || preview || !/^[\w.-]{1,128}$/.test(name) || mask(name) !== name) return
        status((waiting || shown ? ' · ' : '') + '正在生成工具调用 · ' + name)
        waiting = false
        preview = true
      },
      onToolInput(size) {
        bytes += size
        // Logarithmic updates even if a model emits many tiny frames.
        if (
          (!shown && !preview) ||
          (bytes >= Math.max(1024, shown * 2) && performance.now() >= nextAt)
        )
          showBytes()
      },
      finish(usage, outcome) {
        clearTimeout(timer)
        onText = undefined
        const active = waiting || shown || preview
        if (active || outcome === 'empty') {
          const total = bytes && shown !== bytes ? ' → ' + bytes + ' B' : ''
          const label = { ok: '接收完成', failed: '请求未完成', empty: '模型未返回正文或工具' }
          const count = usage ? ` · 输入 ${usage.input} / 输出 ${usage.output} Token` : ''
          status(total + (active ? ' · ' : '') + label[outcome] + count + '\n')
        }
        charge(usage)
      },
    }
  }
  return { observe, text: () => onText?.(), status }
}

function progressPath(call: ToolCall, mask: (value: string) => string) {
  if (call.name === 'list' || call.name === 'search') {
    const args = toolArgs(call)
    if (
      args &&
      (args.path === undefined || (typeof args.path === 'string' && /^\.[\\/]*$/.test(args.path)))
    )
      return '.'
  }
  return operationPath(call, mask)
}

export function toolStart(toolCallId: string, name: string, path?: string) {
  return {
    sessionUpdate: 'tool_call',
    toolCallId,
    title: name,
    name,
    kind: kind(name),
    status: 'pending',
    ...(path && { rawInput: { path } }),
  }
}

export function toolEnd(toolCallId: string, ok: boolean, summary?: string) {
  return {
    sessionUpdate: 'tool_call_update',
    toolCallId,
    status: ok ? 'completed' : 'failed',
    ...(summary && { content: [{ type: 'content', content: { type: 'text', text: summary } }] }),
  }
}

const created = z.object({ terminalId: z.string().min(1).max(256) })
const exited = z.object({ exitCode: z.int().nullish(), signal: z.string().nullish() })
const captured = z.object({ output: z.string(), truncated: z.boolean() })

/** Only the active prompt owns listeners and permission tickets. */
export function turn(
  ctx: Context,
  sessionId: string,
  requestId: string | number | null,
  stop: AbortSignal,
  send: (packet: object) => void,
  permissionTimeoutMs: number,
  cwd: string,
  grants?: Grants,
  activateModel?: () => string,
  team?: { progress: boolean; subagents: boolean },
  observeProgress = false,
  turnId?: string,
) {
  const controller = new AbortController()
  const signal = AbortSignal.any([stop, controller.signal])
  const filter = redactor()
  // Provider call IDs may recur in later steps. ACP IDs must be unique across the session.
  const calls = new Map<
    string,
    { call: ToolCall; toolCallId: string; started: number; summary?: string }
  >()
  const pending = new Map<string, (value: unknown) => void>()
  const refused = new Set<string>()
  let queue: ReturnType<typeof steeringQueue> | undefined
  let ticket: { toolCallId: string; guard: AbortSignal; name: string; args: string } | undefined
  function consume(name: string, guard: AbortSignal, args: readonly string[]) {
    const approval = ticket
    ticket = undefined
    if (
      approval?.guard !== guard ||
      approval.name !== name ||
      approval.args !== JSON.stringify(args)
    )
      throw Error('Editor action needs an exact one-time approval')
    return approval.toolCallId
  }
  function notify(target: string, update: object) {
    if (!stop.aborted)
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: target, update } })
  }
  function update(update: object) {
    if (!signal.aborted) notify(sessionId, update)
  }
  function output(chunk?: string) {
    const text = filter.chunk(chunk)
    if (text) update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
  }

  // Buffer reads may run concurrently. Each response belongs to a single turn and ID.
  async function request(method: string, params: object, guard: AbortSignal) {
    if (guard.aborted || stop.aborted) return
    const id = randomUUID()
    const packet = { jsonrpc: '2.0', id, method, params: { sessionId, ...params } }
    if (Buffer.byteLength(JSON.stringify(packet)) > maxBytes)
      throw Error('Request exceeds the ACP frame limit. Split it into smaller operations.')
    const choice = Promise.withResolvers<unknown>()
    pending.set(id, choice.resolve)
    let grace: NodeJS.Timeout | undefined
    using _listener = addAbortListener(guard, () => {
      if (!pending.has(id)) return
      if (method !== 'terminal/release')
        send({ jsonrpc: '2.0', method: '$/cancel_request', params: { requestId: id } })
      // A terminal already started by the client may be racing cancellation.
      // Accept a late ID briefly so the caller can still release it.
      if (method === 'terminal/create' && !stop.aborted)
        grace = setTimeout(() => choice.resolve(undefined), 1500)
      else choice.resolve(undefined)
    })
    try {
      send(packet)
      return await choice.promise
    } finally {
      clearTimeout(grace)
      pending.delete(id)
    }
  }

  return {
    sessionId,
    requestId,
    signal,
    update,
    cancel: () => controller.abort(),
    steer(target: string, prompt: string) {
      if (signal.aborted || target !== turnId) return false
      return queue?.offer(prompt) ?? false
    },
    reply(id: unknown, result: unknown) {
      if (typeof id === 'string') pending.get(id)?.(result)
    },
    async buffer(
      path: string,
      guard: AbortSignal,
      write?: { path: string; content: string; version: string },
    ) {
      const timeout = AbortSignal.any([guard, signal, AbortSignal.timeout(30000)])
      if (!write) return request('fs/read_text_file', { path }, timeout)
      const { version, content } = write
      consume('writeBuffer', guard, [write.path, version, content])
      return request('fs/write_text_file', { path, content }, timeout)
    },
    async approve(call: Readonly<ToolCall>, guard: AbortSignal) {
      if (grants?.mode === 'read-only') return false
      const current = calls.get(call.id)
      if (
        !current ||
        current.call.name !== call.name ||
        current.call.arguments !== call.arguments ||
        pending.size ||
        guard.aborted ||
        signal.aborted
      )
        return false
      const { toolCallId } = current
      if (observeProgress) current.summary = '未获得授权，未执行'
      const rawInput: unknown = JSON.parse(call.arguments)
      const text = JSON.stringify(rawInput)
      // A redacted or truncated command is not an accurate description of what would run.
      if (filter.mask(text) !== text || filter.mask(call.name) !== call.name) return false
      const toolCall = {
        toolCallId,
        name: call.name,
        title: call.name,
        kind: kind(call.name),
        rawInput,
        content: [{ type: 'content', content: { type: 'text', text } }],
      }
      const command = call.name === 'run' ? commandSchema.safeParse(rawInput).data : undefined
      const argv = command && [command.program, ...command.args]
      const input = rawInput as Record<string, unknown> | null
      const query = call.name === 'web_search' ? ctx.get('exaQuery')?.(rawInput) : undefined
      if (query && filter.mask(query) !== query) return false
      const scope = argv
        ? grants?.command(argv)
        : query
          ? 'search'
          : grants && (call.name === 'write' || call.name === 'edit')
            ? fileScope(input?.path)
            : undefined
      // Changing the proposed reply does not change a refused file creation.
      const identity =
        call.name === 'write' &&
        typeof input?.path === 'string' &&
        typeof input.content === 'string'
          ? JSON.stringify([input.path, input.content])
          : text
      const action = call.name + '\n' + identity
      if (refused.has(action)) throw Error('Already declined this turn. Do not retry.')
      if (!scope || !grants || !(await grants.permits(scope))) {
        const choices = scope && grants ? grants.choices(scope) : []
        const options = [
          ...once,
          ...choices.map(({ id: optionId, name }) => ({ optionId, name, kind: 'allow_always' })),
        ]
        const timeout = AbortSignal.any([guard, signal, AbortSignal.timeout(permissionTimeoutMs)])
        const expiresAt = new Date(Date.now() + permissionTimeoutMs).toISOString()
        const choice = await request(
          'session/request_permission',
          { toolCall, options, _meta: { 'aicode/expiresAt': expiresAt } },
          timeout,
        )
        const selected = selection.safeParse(choice).data?.outcome.optionId
        if (timeout.aborted || selected !== 'allow-once') {
          refused.add(action)
          if (timeout.aborted) {
            if (observeProgress) current.summary = '审批超时或已取消，未执行'
            throw Error('Approval timed out or cancelled. Do not retry.')
          }
          if (selected === 'reject-once') {
            if (observeProgress) current.summary = '已拒绝，未执行'
            return false
          }
          const grant = choices.find((option) => option.id === selected)
          if (!grants || !grant) throw Error('No valid client approval. Do not retry.')
          await grants.grant(grant, timeout)
          refused.delete(action)
        }
      }
      if (signal.aborted || guard.aborted) return false
      delete current.summary
      if (argv) {
        ticket = { toolCallId, guard, name: 'run', args: JSON.stringify(argv) }
      } else if (call.name === 'writeBuffer') {
        const { path, version, content } = rawInput as Record<string, unknown>
        ticket = {
          toolCallId,
          guard,
          name: call.name,
          args: JSON.stringify([path, version, content]),
        }
      }
      update({ sessionUpdate: 'tool_call_update', toolCallId, status: 'in_progress' })
      return true
    },
    async executeCommand(argv: readonly string[], guard: AbortSignal, timeoutMs: number) {
      const toolCallId = consume('run', guard, argv)
      const timeout = AbortSignal.any([guard, signal, AbortSignal.timeout(timeoutMs)])
      const [command, ...args] = argv
      const createdResult = await request(
        'terminal/create',
        { command, args, cwd, outputByteLimit: 8192 },
        timeout,
      )
      const result = created.safeParse(createdResult)
      if (!result.success) throw Error('Editor terminal creation failed or timed out')
      const terminal = result.data
      try {
        if (timeout.aborted) throw Error('Editor terminal timed out or cancelled')
        update({
          sessionUpdate: 'tool_call_update',
          toolCallId,
          content: [{ type: 'terminal', ...terminal }],
        })
        const exit = exited.safeParse(await request('terminal/wait_for_exit', terminal, timeout))
        if (timeout.aborted) throw Error('Editor terminal timed out or cancelled')
        if (!exit.success) throw Error('Editor terminal wait failed')
        const log = captured.safeParse(await request('terminal/output', terminal, timeout))
        if (!log.success) throw Error('Editor terminal output unavailable')
        return {
          code: exit.data.signal ? null : (exit.data.exitCode ?? null),
          output:
            (log.data.truncated ? '[…truncated…]\n' : '') +
            clip(filter.mask(log.data.output), 8192),
        }
      } finally {
        // ACP release also terminates a running command. Keep cleanup independent
        // of prompt cancellation and bounded if the client stops responding.
        await request(
          'terminal/release',
          terminal,
          AbortSignal.any([stop, AbortSignal.timeout(1500)]),
        )
      }
    },
    async run(
      prompt: string,
      images?: readonly ImageAttachment[],
      audio?: AudioAttachment,
      commands = false,
    ) {
      // A command must never advance the revision that owns an interrupted task.
      function ephemeral(message: string, usage?: Usage) {
        output(message)
        output()
        return {
          stopReason: 'end_turn',
          _meta: { 'aicode/ephemeral': true },
          usage: usage && tokenUsage(usage),
        }
      }
      if (commands && /^\/compact(?:\s|$)/.test(prompt)) {
        activateModel?.()
        const result = await ctx.agent.compact(sessionId, {
          instructions: prompt.slice('/compact'.length).trim(),
          mask: filter.mask,
          signal,
        })
        return ephemeral(
          result.method === 'model' ? '已压缩上下文。' : '已使用本地摘要压缩上下文。',
          result.estimated ? undefined : result.usage,
        )
      }
      const manage =
        grants && !images && !audio && /^\/permissions(?: (reset|session))?$/.exec(prompt.trim())
      if (grants && manage) {
        const action = (guard: AbortSignal) => grants.manage(manage[1] ?? '', guard)
        if (commands) return ephemeral(await action(signal))
        const usage = { input: 0, output: 0, cached: 0, estimated: false }
        const result = await ctx.sessions.turn(
          sessionId,
          prompt,
          async (_, guard) => ({ answer: await action(guard) }),
          signal,
          undefined,
          () => ({ usage }),
        )
        output(result.answer)
        output()
        return { stopReason: 'end_turn', usage: tokenUsage(usage) }
      }
      let streamed = false
      const progress = observeProgress ? requestProgress(update, filter.mask) : undefined
      const release = [
        ctx.on('task/plan', (plan, session) => {
          if (session === sessionId)
            update({
              sessionUpdate: 'plan',
              entries:
                plan?.steps.map((step, i) => ({
                  content: filter.mask(step),
                  priority: 'medium',
                  status: i < plan.done ? 'completed' : i === plan.done ? 'in_progress' : 'pending',
                })) ?? [],
            })
        }),
        ctx.on('agent/event', (event, session) => {
          if (session !== sessionId) return
          if (event.type === 'step') {
            if (event.split) {
              if (streamed) output()
              progress?.status('达到单次输出上限，已丢弃未完成的调用，正在分步继续。\n')
            }
            streamed = false
            if (!signal.aborted) queue?.confirm()
          }
          if (event.type === 'tools') output()
          if (event.type === 'text' && event.text) {
            if (!streamed) progress?.text()
            streamed = true
            output(event.text)
          }
        }),
        ctx.on('tool/start', (call) => {
          const toolCallId = randomUUID()
          calls.set(call.id, { call, toolCallId, started: performance.now() })
          update(toolStart(toolCallId, filter.mask(call.name), progressPath(call, filter.mask)))
        }),
        ctx.on('workspace/list', (id, count, truncated) => {
          const current = calls.get(id)
          if (current?.call.name !== 'list') return
          const label = count || truncated ? `列出 ${count} 个文件` : '未找到可列出的文件'
          current.summary = label + (truncated ? '，结果已截断' : '')
        }),
        ctx.on('tool/end', (call, result) => {
          const current = calls.get(call.id)
          if (current?.call !== call) return
          calls.delete(call.id)
          if (ticket?.toolCallId === current.toolCallId) ticket = undefined
          let summary = current.summary
          if (result.ok && (summary || progress))
            summary = `${summary ?? '已完成'} · ${Math.ceil(performance.now() - current.started)} ms`
          else if (!result.ok && progress) summary ??= '执行失败'
          update(toolEnd(current.toolCallId, result.ok, summary))
        }),
      ]
      if (progress) {
        let check: { signal: AbortSignal; timer?: NodeJS.Timeout; start: number } | undefined
        release.push(
          ctx.on('verification/start', (signal) => {
            clearTimeout(check?.timer)
            check = { signal, start: performance.now() }
            check.timer = setTimeout(() => {
              if (check?.signal !== signal || signal.aborted) return
              delete check.timer
              progress.status('正在验证项目')
            }, 2500)
          }),
          ctx.on('verification/end', (ok, _, signal) => {
            if (!check || signal !== check.signal) return
            clearTimeout(check.timer)
            const elapsed = performance.now() - check.start
            if (!check.timer)
              progress.status(` · ${ok ? '通过' : '未通过'} · ${(elapsed / 1000).toFixed(1)} 秒\n`)
            check = undefined
          }),
          () => clearTimeout(check?.timer),
        )
      }
      if (team?.progress)
        release.push(
          ctx.on('team/progress', (index, role, status, id) => {
            const parent = id && calls.get(id)
            if (!parent || parent.call.name !== 'delegate') return
            update({
              sessionUpdate: 'tool_call_update',
              toolCallId: parent.toolCallId,
              status: 'in_progress',
              _meta: { 'aicode/worker': { index, role, status } },
            })
          }),
        )
      if (team?.subagents) {
        const mask = historyMask(filter.mask)
        const ids = new WeakMap<ToolCall, string>()
        const child = (index: number, id?: string) => {
          const parent = id && calls.get(id)
          if (!parent || parent.call.name !== 'delegate') return
          return parent.toolCallId + '-' + (index + 1)
        }
        release.push(
          ctx.on('team/progress', (index, role, status, id, detail) => {
            const subagentSessionId = child(index, id)
            if (!subagentSessionId) return
            const name = { research: '调研', implement: '实现', review: '审查' }[role] ?? role
            const info = { subagentSessionId, name: name + ' ' + (index + 1) }
            if (status === 'running') {
              update({
                sessionUpdate: 'subagent_spawned',
                ...info,
                task: mask(detail?.task ?? ''),
                state: 'running',
                capabilities: {},
              })
              return
            }
            // The client seals the child transcript on its terminal state.
            if (detail?.answer && !signal.aborted)
              notify(subagentSessionId, {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: mask(detail.answer) },
              })
            notify(sessionId, {
              sessionUpdate: 'subagent_state_update',
              ...info,
              state: signal.aborted ? 'cancelled' : status === 'done' ? 'completed' : 'failed',
            })
          }),
          ctx.on('team/tool', (index, id, call, ok) => {
            const target = child(index, id)
            if (!target || signal.aborted) return
            if (ok === undefined) {
              const key = randomUUID()
              ids.set(call, key)
              notify(target, toolStart(key, mask(call.name), progressPath(call, mask)))
            } else {
              const key = ids.get(call)
              if (key) notify(target, toolEnd(key, ok))
            }
          }),
        )
      }
      if (grants?.mode === 'read-only')
        release.push(
          ctx.on('tool/deny', (tool) =>
            tool.access !== 'read' ||
            tool.requiresApproval ||
            tool.name === 'delegate' ||
            tool.name === 'processLog'
              ? true
              : undefined,
          ),
        )
      try {
        if (turnId) queue = steeringQueue()
        const result = await ctx.agent.run(prompt, {
          session: sessionId,
          modelName: activateModel?.(),
          observeRequest: progress?.observe,
          steer: queue?.take,
          signal,
          images,
          audio,
        })
        if (!streamed) output(result.answer)
        output()
        return {
          stopReason: 'end_turn',
          usage: result.estimated ? undefined : tokenUsage(result.usage),
        }
      } finally {
        queue?.clear(true)
        queue = undefined
        for (const off of release) off()
      }
    },
  }
}
