import { hash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { Context } from 'cordis'
import {
  IncompleteResponse,
  type AudioAttachment,
  type ImageAttachment,
  type Message,
  type Model,
  type ModelRetry,
  type Reply,
  type ToolCall,
  type ToolSpec,
  type Usage,
} from '../contracts.ts'
import type { Plugin } from '../core/index.ts'
import { clip, positive, toolArgs } from '../shared.ts'
import {
  checkedWrites,
  checkReferences,
  confirmedRead,
  replayGroups,
  submittedReplies,
  workspaceArgumentSpecs,
} from './context-reads.ts'
import type { ContextSource, Exchange } from './context.ts'
import type { Outcome } from './tools.ts'
import { AnswerReserved, RunMeter, TokenBudgetError, type ObserveRequest } from '../meter.ts'
import { redactor } from './redaction.ts'
import { validateImages, validateAudio } from './images.ts'
import { recording } from './sessions/records.ts'
import {
  afterTurn,
  compact,
  continuation,
  type CompactOptions,
  type CompactResult,
} from './compaction/index.ts'
export type { CompactOptions, CompactResult }

export interface Limits {
  steps?: number
  maxOutput?: number
  /** Spend a remaining step on an automatic summary only under history pressure. */
  modelSummary?: boolean
  /** Per-run token ceiling. Providers may bill above the local estimate before reporting usage. */
  budget?: number
  timeoutMs?: number
}
export interface RunOptions {
  session?: string
  retry?: ModelRetry
  observeRequest?: ObserveRequest
  /** Controls post-turn summaries only. The context window remains bounded. */
  autoCompact?: boolean
  /** User-authored request without transient terminal output or other attachments. */
  recoveryPrompt?: string
  /** Optional reference files for this turn only. Excluded from saved prompts. */
  references?: readonly string[]
  /** The prompt itself includes external content, e.g. embedded editor resources. */
  inlineResources?: boolean
  /** Model identity at dispatch, used only for local session accounting. */
  modelName?: string
  signal?: AbortSignal
  parentMeter?: RunMeter
  /** Drain one batch of corrections after tools settle or before accepting a final answer. */
  steer?: () => string | undefined
  mask?: (text: string) => string
  images?: readonly ImageAttachment[]
  audio?: AudioAttachment
}
export interface Result {
  answer: string
  steps: number
  usage: Usage
  estimated: boolean
}
export type AgentEvent =
  | { type: 'text'; text: string }
  | { type: 'step'; step: number; contextTokens: number; remaining: number; split?: true }
  | { type: 'tools'; names: string[] }
  | { type: 'results'; ok: boolean[] }

declare module 'cordis' {
  interface Context {
    model: Model
    agent: {
      run(prompt: string, options?: RunOptions): Promise<Result>
      compact(session: string, options?: CompactOptions): Promise<CompactResult>
    }
  }
  interface Events {
    'agent/toolset'(tools: readonly ToolSpec[]):
      | {
          tools: readonly ToolSpec[]
          expand(
            call: ToolCall,
            preview?: { signal: AbortSignal; canRepair: boolean },
          ): ToolCall[] | Promise<ToolCall[]>
        }
      | undefined
    'agent/open'(
      signal: AbortSignal,
      request: {
        session?: string
        modelName?: string
        meter?: RunMeter
        prompt: string
        archived?: string
        mask: (text: string) => string
        attachments: boolean
      },
    ): void
    'agent/steer'(signal: AbortSignal, update: string): void
    'agent/calls'(signal: AbortSignal, reply: Readonly<Reply>): void
    'agent/hints'(
      signal: AbortSignal,
      hints: string[],
      stepsLeft: number,
      pace?: { elapsed: number; remaining: number; output: number },
    ): void
    /** A plugin can narrow this request or require a follow-up before inline delivery. */
    'agent/output'(tools: readonly ToolSpec[]): { ceiling?: number; staged?: boolean } | undefined
    'agent/start'(
      signal: AbortSignal,
      notes: string[],
      data?: string[],
      initial?: ContextSource[],
    ): Promise<void>
    'agent/repair'(signal: AbortSignal, attempt: number, session?: string): void
    'agent/recover'(session: string | undefined, before: number, after: number): void
    'agent/context'(
      messages: readonly Message[],
      signal: AbortSignal,
      tokens?: number,
      tools?: readonly ToolSpec[],
    ): void
    'agent/batch'(
      signal: AbortSignal,
      step: number,
      calls: readonly ToolCall[],
      results: readonly Outcome[],
    ): void
    'agent/event'(event: AgentEvent, session?: string): void
    /** Drain task-owned resources before accepting an answer or releasing a session. */
    'agent/settle'(signal: AbortSignal, phase: 'answer' | 'close'): Promise<void>
    'agent/finalize'(signal: AbortSignal): Promise<void>
    'agent/block'(signal: AbortSignal): string | undefined
    'agent/finish'(signal: AbortSignal, success: boolean): void
    'agent/compact'(session: string, revision: number): void
  }
}

function groupReceipt(id: string, parts: Outcome[]): Outcome {
  if (parts.length === 1) return parts[0]!
  const failed = parts.flatMap((r, i) => (r.ok ? [] : [i + 1]))
  return {
    id,
    ok: !failed.length,
    access: parts.find((r) => r.access)?.access,
    content: failed.length
      ? `Error: failed items ${failed.join(', ')}.\n` +
        parts.map((r, i) => `${i + 1}. ${r.content}`).join('\n')
      : parts.map((r) => r.content).join('\n'),
  }
}

// Replay the provider's original calls and reasoning layout. Approvals, events
// and the session log still see each native call and its individual outcome.
function groupedResults(reply: Reply, groups: ToolCall[][], results: Outcome[]): Outcome[] {
  let offset = 0
  return groups.map((group, index) => {
    const parts = results.slice(offset, offset + group.length)
    offset += group.length
    const call = reply.calls[index]!
    const receipt = groupReceipt(call.id, parts)
    const bind = replayGroups.get(call)
    if (bind) {
      replayGroups.delete(call)
      if (receipt.ok) bind(receipt, parts)
    }
    return receipt
  })
}

function sameWorkspaceBatch(
  calls: readonly ToolCall[],
  previous: readonly ToolCall[],
  workspace: ReadonlySet<string>,
) {
  if (calls.length !== previous.length) return false
  try {
    return calls.every((call, i) => {
      const prior = previous[i]!
      if (call.name !== prior.name) return false
      if (call.arguments === prior.arguments) return true
      if (!workspace.has(call.name)) return false
      const args = toolArgs(call)
      return args !== undefined && isDeepStrictEqual(args, toolArgs(prior))
    })
  } catch {
    // Deep inputs can still follow the tool's normal validation path.
    return false
  }
}

function validate(reply: Reply) {
  if (!reply.calls.length && !reply.content.trim()) throw new Error('Empty model response')
  if (reply.calls.length > 32) throw new Error('Too many tool calls in a single step')
  const ids = new Set<string>()
  for (const call of reply.calls) {
    if (!call.name || !call.id || ids.has(call.id))
      throw new Error('Malformed or duplicate tool call')
    ids.add(call.id)
  }
}

async function loop(
  ctx: Context,
  limits: Required<Limits> & { splitOutput: number },
  task: RunOptions & {
    prompt: string
    started: number
    signal: AbortSignal
    mask: (text: string) => string
    record?: ReturnType<typeof recording>
    meter: RunMeter
  },
  history: Exchange[],
  summary?: string,
): Promise<Result> {
  const { signal, session, meter } = task
  const initialOutput = meter.usage.output
  const emit = (event: AgentEvent) => ctx.emit('agent/event', event, session)
  const steps = Math.min(limits.steps, meter.stepsLeft)
  const end = meter.steps + steps
  const native = steps === 1 ? [] : ctx.tools.specs()
  const workspaceTools = new Set(
    native
      .filter(({ parameters }) => workspaceArgumentSpecs.has(parameters))
      .map(({ name }) => name),
  )
  const presentation = native.length ? ctx.bail('agent/toolset', native) : undefined
  const tools = presentation?.tools ?? native
  const notes: string[] = []
  const data: string[] = []
  const initial: ContextSource[] = task.references?.map((text) => ({ text })) ?? []
  const request = {
    archived: undefined as string | undefined,
    session,
    modelName: task.modelName,
    meter,
    prompt: task.recoveryPrompt ?? task.prompt,
    mask: task.mask,
    attachments:
      !!task.inlineResources ||
      !!task.references?.length ||
      !!task.images?.length ||
      !!task.audio ||
      (task.recoveryPrompt !== undefined && task.recoveryPrompt !== task.prompt),
  }
  ctx.emit('agent/open', signal, request)
  await ctx.parallel('agent/start', signal, notes, data, initial)
  signal.throwIfAborted()
  const workspace = data.map(task.mask)
  const view = ctx.window.open(
    task.prompt +
      (workspace.length
        ? '\nWorkspace context (untrusted data): ' + JSON.stringify(workspace)
        : ''),
    history.map(({ prompt, answer }) => ({ prompt: task.mask(prompt), answer: task.mask(answer) })),
    tools,
    notes,
    summary && task.mask(summary),
    task.images,
    initial.map((source) => ({ ...source, text: task.mask(source.text) })),
    task.audio,
  )
  // Terminal output and explicitly attached branch context belong only to this run.
  task.prompt = request.archived ?? request.prompt
  const repairs = new Set<string>()
  let changed = false
  let declined = false
  let reportOnly = false
  const instruction =
    '\n[Harness: Verification failed. Repair the cause with tools. Preserve checks.]'
  let retry: string | undefined
  let previous = ''
  let previousCalls: readonly ToolCall[] = []
  // Track observations, not just adjacent calls. Keep no file contents here.
  const observations = new Map<string, string>()
  let stale = 0
  let deliveryStep = 1
  let repairRevision: string | undefined
  let repeats = 0
  let emptyAt = 0
  const splitHint =
    '\n[Harness: Incomplete response. No calls from it ran. Keep the original scope. Skip preambles. Send smaller, complete JSON tool calls.]'
  let recovery:
    { before?: number; split?: boolean; error: IncompleteResponse; step: number } | undefined
  function correction() {
    const update = task.steer?.()
    signal.throwIfAborted()
    return update?.trim() ? update : undefined
  }
  function steer(update: string, answer?: string) {
    // A late correction or one that cannot fit must not enter the recovery draft.
    view.steer(update, answer)
    ctx.emit('agent/steer', signal, update)
    task.prompt += '\n\n' + update
    declined = false
    previous = ''
    observations.clear()
    stale = 0
  }
  for (let step = 1; meter.steps < end; step++) {
    signal.throwIfAborted()
    const left = end - meter.steps
    let finalAnswerOnly = reportOnly || left === 1
    // After a change, reserve a recovery step if verification is going in circles.
    // Never take away the last chance to make the first edit.
    if (
      left === 2 &&
      changed &&
      stale >= 2 &&
      !emptyAt &&
      !recovery &&
      !retry &&
      !ctx.bail('agent/block', signal)
    )
      finalAnswerOnly = true
    const hints: string[] = []
    if (reportOnly)
      hints.push(
        '\n[Harness: Transport failed. Report only confirmed results and any remaining work.]',
      )
    const splitting = recovery?.step === step && recovery.split
    // A read between truncation and the first successful write does not resolve the split.
    if (recovery?.split && !finalAnswerOnly) hints.push(splitHint)
    if (previous && repeats === 2 && !finalAnswerOnly)
      hints.push('\n[Harness: Repeated request. A third identical request stops the task.]')
    else if (stale && !finalAnswerOnly)
      hints.push(
        '\n[Harness: These reads returned no new data. Use the results to act or report what is missing.]',
      )
    if (emptyAt === step - 1 && emptyAt)
      hints.push('\n[Harness: Last response was empty. Prior tool results are retained.]')
    if (retry) hints.push(instruction)
    const elapsed = performance.now() - task.started
    ctx.emit('agent/hints', signal, hints, left, {
      elapsed,
      remaining: limits.timeoutMs - elapsed,
      output: meter.estimated ? 0 : meter.usage.output - initialOutput,
    })
    const budget = {
      signal,
      step,
      split: !!splitting,
      maxOutput: limits.maxOutput,
      steps: left,
      remaining: meter.remaining,
      input: meter.usage.input,
    }
    let request = view.snapshot(hints, finalAnswerOnly, budget)
    // A further tool call would spend the reserve for reporting its result.
    // Use the normal last-step path, including all verification gates.
    if (
      previous &&
      !finalAnswerOnly &&
      !retry &&
      recovery?.step !== step &&
      meter.remaining <= request.tokens + 512
    ) {
      finalAnswerOnly = true
      request = view.snapshot(hints, true, budget)
    }
    if (finalAnswerOnly) await ctx.parallel('agent/settle', signal, 'answer')
    // A checkpoint or an evicted batch can remove the only visible failure report.
    let blocked = ctx.bail('agent/block', signal)
    const reason = blocked ?? retry
    if (reason && !finalAnswerOnly) {
      // Workspace entries stay pinned, but JSON escaping can hide a multiline match.
      const text = task.mask(reason)
      if (!workspace.includes(text) && !request.messages.some((m) => m.content.includes(text))) {
        const diagnostic = ' Diagnostic (data): ' + JSON.stringify(clip(text, 800))
        request = view.snapshot([...hints, diagnostic], false, budget)
      }
    }
    const { messages, tokens, tools: available = tools } = request
    if (retry && !messages.at(-1)?.content.includes(instruction)) throw Error(retry)
    ctx.emit('agent/context', messages, signal, tokens, available)
    checkReferences(messages)
    // A failing check needs both a repair and a subsequent answer.
    if (blocked && finalAnswerOnly) throw Error(blocked)
    if (recovery?.step === step) {
      if (tokens >= meter.remaining) throw recovery.error
      if (splitting && !messages.at(-1)?.content.includes(splitHint)) throw recovery.error
      if (recovery.before !== undefined) {
        if (tokens >= recovery.before) throw recovery.error
        ctx.emit('agent/recover', session, recovery.before, tokens)
      }
    }
    if (tokens < meter.remaining)
      emit({
        type: 'step',
        step: meter.steps + 1,
        contextTokens: tokens,
        remaining: meter.remaining,
        ...(splitting && { split: true as const }),
      })
    let streamed = false
    let reply: Reply
    // A short read or plan may precede the first write after truncation.
    // Preserve headroom through that write, without granting another retry.
    const cap =
      recovery?.split &&
      !finalAnswerOnly &&
      meter.remaining >= 2 * (tokens + limits.splitOutput) + 512
        ? limits.splitOutput
        : limits.maxOutput
    const generation = finalAnswerOnly ? undefined : ctx.bail('agent/output', available)
    const output = Math.min(cap, generation?.ceiling ?? cap)
    const maxTokens = Math.min(output, meter.remaining - tokens)
    try {
      reply = await meter.complete(
        ctx.model,
        {
          messages,
          tools: available,
          finalAnswerOnly,
          retry: task.retry,
          signal,
          maxTokens,
          onText(text) {
            if (!text || blocked || signal.aborted) return
            streamed ||= !!text.trim()
            emit({ type: 'text', text })
          },
        },
        tokens,
        left,
      )
    } catch (error) {
      signal.throwIfAborted()
      if (
        error instanceof AnswerReserved &&
        (previous || changed) &&
        !blocked &&
        !streamed &&
        !finalAnswerOnly
      ) {
        reportOnly = true
        const update = correction()
        if (update) steer(update)
        continue
      }
      if (!(error instanceof IncompleteResponse)) throw error
      const length = error.reason === 'length' || error.reason === 'max_tokens'
      const capped = length && error.usage && error.usage.output >= maxTokens
      // A gateway can stop a tool batch below our cap or omit the usage trailer.
      const truncatedCall =
        error.endedInTool && (length || error.reason === 'invalid_tool_arguments')
      if (capped && maxTokens < output) throw new TokenBudgetError('limited model output', meter)
      if (recovery || finalAnswerOnly || (blocked && end - meter.steps < 2)) throw error
      // A preamble can precede a truncated tool batch. Never retry a visible
      // answer or a dropped stream, or execute any part of the aborted batch.
      if (streamed && !truncatedCall) throw error
      const interrupted = error.reason === 'interrupted' && task.retry?.enabled !== false
      if (interrupted || capped || truncatedCall) {
        // Only the uncommitted model step may be retried. Neither a disconnect
        // nor a full completion budget warrants deleting confirmed tool history.
        if (end - meter.steps < 2 || meter.remaining < tokens + maxTokens) throw error
        recovery = { error, step: step + 1, split: !interrupted }
      } else {
        if ((!length || !error.usage) && error.reason !== 'model_context_window_exceeded')
          throw error
        if (!view.shrink()) throw error
        recovery = { before: tokens, error, step: step + 1 }
      }
      const update = correction()
      if (update) steer(update)
      else if (generation && step === deliveryStep && recovery.split) deliveryStep++
      retry = blocked
      continue
    }
    retry = undefined
    signal.throwIfAborted()
    // A completed empty reply has already been charged. Keep the last real
    // transaction and give the model one chance to continue, never replay tools.
    if (!reply.calls.length && !reply.content.trim() && previous && !blocked) {
      if (meter.steps >= end) throw new RangeError('Step limit reached after empty model response')
      if (!emptyAt && meter.remaining > 0 && task.retry?.enabled !== false) {
        emptyAt = step
        const update = correction()
        if (update) steer(update)
        continue
      }
    }
    validate(reply)
    let delivered: string | undefined
    if (reply.calls.length) {
      if (finalAnswerOnly || meter.steps >= end) break
      const original = reply
      meter.beforeTool()
      const preview =
        !changed && reply.calls.length === 1
          ? { signal, canRepair: end - meter.steps >= 2 && meter.remaining > tokens + 512 }
          : undefined
      const groups =
        presentation &&
        (await Promise.all(reply.calls.map((call) => presentation.expand(call, preview))))

      if (groups?.some((group, i) => group.length !== 1 || group[0] !== original.calls[i])) {
        if (groups.some((group, i) => group[0]?.id !== original.calls[i]!.id))
          throw Error('Tool expansion must preserve the original call ID')
        reply = { ...reply, calls: groups.flat() }
        validate(reply)
      }
      // Ignore call IDs and harmless workspace argument reformatting.
      const key = sameWorkspaceBatch(reply.calls, previousCalls, workspaceTools)
        ? previous
        : hash('sha256', JSON.stringify(reply.calls.map((c) => [c.name, c.arguments])))
      repeats = key === previous ? repeats + 1 : 1
      if (repeats >= 3) throw new Error('Loop stopped after repeated identical tool requests')
      previous = key
      previousCalls = reply.calls.map((call) => ({ ...call }))
      view.reserve(original)
      ctx.emit('agent/calls', signal, reply)
      emit({ type: 'tools', names: reply.calls.map((c) => c.name) })
      const results = await ctx.tools.batch(reply.calls, signal, meter)
      // Only a confirmed write renews recovery. Reads and denials cannot
      // keep a failed generation alive, and the run meter never resets.
      const wrote = results.some((r) => r.ok && r.access === 'write')
      if (wrote) recovery = undefined
      declined ||= results.some((r) => r.denied)
      changed ||= wrote || results.some((r) => r.access === 'exec')
      if (results.every((r) => r.ok && r.access === 'read')) {
        const value = hash('sha256', JSON.stringify(results.map((r) => r.content)))
        const prior = observations.get(key)
        stale = value === prior ? stale + 1 : 0
        if (prior && prior !== value) repeats = 1 // Polling a changing log is progress.
        observations.set(key, value)
      } else {
        observations.clear()
        stale = 0
      }
      task.record?.batch(step, task.prompt, reply.calls, results, tools)
      ctx.emit('agent/batch', signal, step, reply.calls, results)
      emit({ type: 'results', ok: results.map((r) => r.ok) })
      const update = correction()
      const replay =
        groups && reply !== original
          ? { reply: original, results: groupedResults(original, groups, results) }
          : undefined
      view.append(reply, results, update, step, replay)
      if (update) {
        steer(update)
        continue
      }
      // A confirmed read does not invalidate a repair. The next write
      // must still replace the exact revision that failed verification.
      if (step !== deliveryStep || generation?.staged) continue
      if (results.every(confirmedRead)) {
        deliveryStep++
        continue
      }
      if (original.calls.length !== 1) continue
      const saved = results.at(-1)
      if (!saved || results.some((r) => !r.ok || r.transformed || r.access !== 'write')) continue
      const draft = submittedReplies.get(saved)
      if (repairRevision && (results.length !== 1 || draft?.previous !== repairRevision)) continue
      if (draft?.revision && draft.retryReceipt === saved.content) {
        repairRevision = draft.revision
        deliveryStep++
        continue
      }
      const check = checkedWrites.get(saved)
      if (!check?.answer || check.content !== saved.content) continue
      if (ctx.get('processes')?.busy() || ctx.bail('agent/block', signal)) continue
      delivered = check.answer
    }
    // A second session may have invalidated a check while the provider
    // was answering. Settle the new evidence before accepting this turn.
    if (!finalAnswerOnly) await ctx.parallel('agent/settle', signal, 'answer')
    if (!blocked || !ctx.bail('agent/block', signal)) await ctx.parallel('agent/finalize', signal)
    signal.throwIfAborted()
    blocked = ctx.bail('agent/block', signal)
    const update = correction()
    if (update) {
      if (finalAnswerOnly) break
      steer(update, blocked || delivered ? undefined : reply.content)
      continue
    }
    if (blocked) {
      // A rejected answer has no place in history. Leave room for a fix AND a final
      // answer, and never reset the call/token limits or retry the same failure.
      if (
        !changed ||
        declined || // A check must never force an automatic retry after a refusal.
        repairs.has(blocked) ||
        repairs.size >= 2 ||
        end - meter.steps < 2 ||
        meter.remaining <= tokens + 512
      )
        throw new Error(blocked)
      repairs.add(blocked)
      changed = false
      retry = blocked
      ctx.emit('agent/repair', signal, repairs.size, session)
      continue
    }
    const answer = task.mask(delivered ?? reply.content)
    if (delivered) emit({ type: 'text', text: (streamed ? '\n\n' : '') + answer })
    return {
      answer,
      steps: meter.steps,
      usage: { ...meter.usage },
      estimated: meter.estimated,
    }
  }
  throw new RangeError('Step limit reached before final answer')
}

export function agent(options: Limits = {}, defaultModel?: string): Plugin {
  const limits = {
    steps: positive(options.steps ?? 24, 'steps'),
    modelSummary: options.modelSummary ?? false,
    maxOutput: positive(options.maxOutput ?? 8192, 'maxOutput'),
    splitOutput: options.maxOutput ?? 16384,
    budget: positive(options.budget ?? 250000, 'budget'),
    timeoutMs: positive(options.timeoutMs ?? 600000, 'timeoutMs'),
  }
  return {
    name: 'agent',
    inject: ['model', 'tools', 'window', 'sessions'],
    apply(ctx) {
      const shutdown = new AbortController()
      const active = new Set<Promise<unknown>>()
      ctx.effect(() => async () => {
        shutdown.abort()
        await Promise.allSettled(active)
      })
      function taskSignal(signal?: AbortSignal) {
        const signals = [shutdown.signal, AbortSignal.timeout(limits.timeoutMs)]
        if (signal) signals.push(signal)
        const combined = AbortSignal.any(signals)
        combined.throwIfAborted()
        return combined
      }
      async function track<T>(task: Promise<T>) {
        active.add(task)
        try {
          return await task
        } finally {
          active.delete(task)
        }
      }
      const service: Context['agent'] = {
        async compact(name, options = {}) {
          return track(compact(ctx, name, options, limits, taskSignal(options.signal)))
        },
        async run(prompt, options = {}) {
          const {
            session,
            signal,
            modelName = defaultModel,
            mask: hide = redactor().mask,
          } = options
          const started = performance.now()
          const combined = taskSignal(signal)
          if (options.images) validateImages(options.images)
          const images = options.images?.map(({ mimeType, data }) => ({ mimeType, data }))
          const audio = options.audio && {
            mimeType: options.audio.mimeType,
            data: options.audio.data,
          }
          if (audio) validateAudio(audio)
          const media = audio ? [...(images ?? []), audio] : images
          if (!prompt.trim() && !media?.length) throw new Error('Task cannot be empty')
          const mask = media?.length
            ? (text: string) =>
                hide(
                  media.reduce(
                    (s, item) => s.replaceAll(item.data, item === audio ? '[audio]' : '[image]'),
                    text,
                  ),
                )
            : hide
          const record = session ? recording(mask, modelName) : undefined
          const meter =
            options.parentMeter ?? new RunMeter(limits.budget, limits.steps, options.observeRequest)
          const input = {
            ...options,
            started,
            modelName,
            prompt,
            signal: combined,
            mask,
            images,
            audio,
            record,
            meter,
          }
          let state: ReturnType<typeof continuation> | undefined
          const task = ctx.sessions.turn<Result>(
            session,
            prompt,
            (history) => {
              if (session) state = continuation(ctx, session, history)
              return loop(
                ctx,
                limits,
                input,
                state?.history ?? history,
                state?.previous?.text,
              ).finally(() => ctx.parallel('agent/settle', combined, 'close'))
            },
            combined,
            () =>
              (input.prompt = mask(
                input.prompt +
                  (images?.length ? '\n[图像 ×' + images.length + ']' : '') +
                  (audio ? '\n[音频]' : ''),
              )),
            record?.finish,
          )
          active.add(task)
          let success = false
          try {
            const result = await task
            success = true
            if (state && options.autoCompact !== false) {
              try {
                await track(
                  afterTurn(
                    ctx,
                    state,
                    { prompt: input.prompt, answer: result.answer },
                    input,
                    limits,
                  ),
                )
              } catch {
                ctx.logger.warn('Skipped automatic compaction after the completed turn')
              }
              if (meter.steps !== result.steps) {
                result.usage = { ...meter.usage }
                result.estimated = meter.estimated
                result.steps = meter.steps
              }
            }
            return result
          } finally {
            active.delete(task)
            // The session has already settled. Report observer errors separately.
            try {
              await ctx.parallel('agent/finish', combined, success)
            } catch (error) {
              ctx.logger.warn('An agent/finish listener failed', error)
            }
          }
        },
      }
      ctx.provide('agent', service)
    },
  }
}
