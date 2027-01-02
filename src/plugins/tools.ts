import { ApprovalDenied, confirm, type Approval } from './approval.ts'
import type { Context } from 'cordis'
import {
  prepareTool,
  type Tool,
  type ToolCall,
  type ToolContext,
  type ToolSpec,
} from '../contracts.ts'
import type { RunMeter } from '../meter.ts'
import { type Plugin, provide } from '../core/index.ts'
import { clip, errorText, positive } from '../shared.ts'

export interface Outcome {
  id: string
  content: string
  ok: boolean
  access?: Tool['access']
  transformed?: true
  denied?: true
}

// Bind metadata to the actual receipt, never a model-supplied call ID.
const onResult = new WeakMap<ToolContext, (result: Outcome) => void>()
export const maxToolOutput = 24000
type Output = Pick<Outcome, 'content'>
const pages = new WeakMap<Output, { content: string; render: (cap: number) => string }>()

export function confirmResult(
  context: ToolContext,
  content: string,
  confirm: (result: Outcome) => void,
  access: 'read' | 'write' = 'read',
) {
  onResult.set(context, (result) => {
    if (result.access === access && result.content === content) confirm(result)
  })
  return content
}

// Let a read shorten its own receipt without undoing redactions or dropping diagnostics.
export function pagedRead(
  context: ToolContext,
  render: (cap: number) => string,
  confirm?: (result: Outcome) => void,
) {
  const content = render(maxToolOutput)
  return confirmResult(context, content, (result) => {
    pages.set(result, { content, render })
    confirm?.(result)
  })
}

export function fitOutput(result: Output, cap: number) {
  if (result.content.length <= cap) return result.content
  const page = pages.get(result)
  if (page && (page.content === result.content || result.content.startsWith(page.content + '\n'))) {
    const notes = clip(result.content.slice(page.content.length), Math.floor(cap / 2))
    return page.render(cap - notes.length) + notes
  }
  return clip(result.content, cap)
}

// A saved file and its optional check have independent outcomes.
export const inlineChecks = new WeakMap<Outcome, Outcome | null>()
// A projected input can fail validation before it has any native calls.
export const inputErrors = new WeakMap<ToolCall, string>()

interface Toolkit {
  add(tool: Tool): () => void
  has(name: string): boolean
  specs(): readonly ToolSpec[]
  reads(parent: ToolContext): {
    specs: readonly ToolSpec[]
    batch(calls: readonly { name: string; args: string }[], signal: AbortSignal): Promise<Outcome[]>
  }
  enqueue<T>(signal: AbortSignal, job: () => Promise<T>): Promise<T>
  batch(calls: readonly ToolCall[], signal: AbortSignal, meter?: RunMeter): Promise<Outcome[]>
}

declare module 'cordis' {
  interface Context {
    tools: Toolkit
    policy: { allows(tool: Tool): boolean }
  }
  interface Events {
    'tool/deny'(tool: Readonly<Tool>): true | undefined
    'tool/start'(call: ToolCall): void
    'tool/dispatch'(call: ToolCall, access: 'write' | 'exec', signal: AbortSignal): void
    'tool/before'(call: ToolCall, signal: AbortSignal): Promise<void>
    'tool/result'(
      call: ToolCall,
      result: Readonly<Outcome>,
      signal: AbortSignal,
    ): Promise<string | undefined>
    'tool/end'(call: ToolCall, result: Outcome, signal?: AbortSignal): void
    /** Optional read after a committed write. Runs in the same lane under normal tool policy. */
    'tool/check'(call: ToolCall, args: Readonly<Record<string, unknown>>): ToolCall | undefined
    'tools/complete'(results: Outcome[], signal: AbortSignal): Promise<void>
  }
}

export function permissions(options: { write?: boolean; exec?: boolean } = {}): Plugin {
  return provide('policy', {
    allows: ({ access }) => access === 'read' || options[access] === true,
  })
}

export function register(
  name: string,
  tools: readonly Tool[] | ((ctx: Context) => readonly Tool[]),
  ...dependencies: string[]
): Plugin {
  return {
    name,
    inject: ['tools', ...dependencies],
    apply(ctx) {
      const entries = typeof tools === 'function' ? tools(ctx) : tools
      for (const tool of entries) ctx.effect(() => ctx.tools.add(tool))
    },
  }
}

export type ToolApproval = Approval<Readonly<ToolCall & { requiresApproval?: boolean }>>

export function toolkit(
  concurrency = 4,
  approveTool?: ToolApproval,
  selectTool?: (name: string) => boolean,
): Plugin {
  positive(concurrency, 'concurrency')
  return {
    name: 'tools',
    inject: ['policy'],
    apply(ctx) {
      const registry = new Map<string, Tool>()
      const outer = new WeakMap<ToolContext, string>()
      const allowed = (tool: Tool) =>
        (!tool.requiresApproval || !!approveTool) &&
        ctx.policy.allows(tool) &&
        (!selectTool || selectTool(tool.name)) &&
        !ctx.bail('tool/deny', tool)
      const needsApproval = (tool: Tool) => tool.access !== 'read' || tool.requiresApproval
      const nestable = (tool: Tool) => !tool.directOnly && !needsApproval(tool)
      const spec = ({ name, description, parameters }: Tool): ToolSpec => ({
        name,
        description,
        parameters,
      })

      async function execute(
        call: ToolCall,
        signal: AbortSignal,
        meter?: RunMeter,
        nested?: ReadonlyMap<string, Tool>,
      ): Promise<Outcome> {
        signal.throwIfAborted()
        const { name, id } = call
        const tool = registry.get(name)
        if (!tool || (nested && (nested.get(name) !== tool || !nestable(tool))) || !allowed(tool))
          return { id, ok: false, content: 'Error: tool unavailable or denied' }
        const { execute: implementation, access, requiresApproval } = tool
        ctx.emit('tool/start', call)
        const context = { signal, meter, id }
        let result: Outcome
        let followUp: { call: ToolCall; tools: Map<string, Tool> } | undefined
        let dispatched = false
        try {
          const error = inputErrors.get(call)
          if (error) throw Error(error)
          const args = JSON.parse(call.arguments)
          const invoke = prepareTool(tool, args)
          // Pin the read before any approval wait. execute rechecks policy and identity after saving.
          const check = access === 'write' && ctx.bail('tool/check', call, args)
          if (check) {
            const target = registry.get(check.name)
            if (!target || !nestable(target) || !allowed(target))
              throw Error('Check unavailable or denied')
            followUp = { call: check, tools: new Map([[check.name, target]]) }
          }
          if (needsApproval(tool) && approveTool)
            await confirm(
              approveTool,
              { ...call, ...(tool.requiresApproval && { requiresApproval: true }) },
              signal,
              'Tool denied by operator',
            )
          await ctx.parallel('tool/before', call, signal)
          signal.throwIfAborted()
          if (
            registry.get(name) !== tool ||
            tool.execute !== implementation ||
            tool.access !== access ||
            tool.requiresApproval !== requiresApproval
          )
            throw Error('Tool changed before execution. Retry with the current tool.')
          if (tool.access !== 'read') {
            ctx.emit('tool/dispatch', call, tool.access, signal)
            dispatched = true
          }
          if (!nested && !needsApproval(tool)) outer.set(context, name)
          const content = await invoke(context)
          result = { id, ok: true, content: clip(content, maxToolOutput), access: tool.access }
        } catch (error) {
          result = { id, ok: false, content: 'Error: ' + clip(errorText(error), 6000) }
          if (dispatched) result.access = tool.access
          if (error instanceof ApprovalDenied) result.denied = true
        } finally {
          outer.delete(context)
        }
        signal.throwIfAborted()
        const text = await ctx.serial('tool/result', call, result, signal)
        signal.throwIfAborted()
        // Keep denial, mutation and execution receipts authoritative.
        if (
          text !== undefined &&
          text !== result.content &&
          result.ok &&
          result.access === 'read'
        ) {
          result.content = clip(text, maxToolOutput)
          result.transformed = true
        }
        if (result.ok && !result.transformed) onResult.get(context)?.(result)
        ctx.emit('tool/end', call, result, signal)
        if (result.ok && followUp) {
          try {
            meter?.beforeTool()
            const receipt = await execute(followUp.call, signal, meter, followUp.tools)
            inlineChecks.set(result, receipt)
            result.content += '\n' + (receipt.ok ? '' : 'Saved, check failed. ') + receipt.content
          } catch {
            signal.throwIfAborted()
            inlineChecks.set(result, null)
            result.content += '\nSaved, check unavailable.'
          }
        }
        return result
      }

      // One ordered lane per workspace instance. Parallel reads live inside each batch.
      let tail = Promise.resolve()
      const tools: Toolkit = {
        add(tool) {
          const { name } = tool
          if (!/^[a-zA-Z0-9_-]{1,64}$/.test(name) || registry.has(name)) {
            throw new Error(`Invalid or duplicate tool: ${name}`)
          }
          registry.set(name, tool)
          let active = true
          return () => {
            if (!active) return
            active = false
            registry.delete(name)
          }
        },
        has(name) {
          const tool = registry.get(name)
          return !!tool && allowed(tool)
        },
        specs() {
          return Array.from(registry.values()).filter(allowed).map(spec)
        },
        // Already inside the batch lane. Re-queuing here would wait for our own parent.
        reads(parent) {
          const owner = outer.get(parent)
          if (!owner) throw Error('No active outer read')
          const snapshot = new Map(
            [...registry].filter(
              ([name, tool]) => name !== owner && nestable(tool) && allowed(tool),
            ),
          )
          let index = 0
          return {
            specs: [...snapshot.values()].map(spec),
            async batch(calls, signal) {
              if (!outer.has(parent)) throw Error('Nested read unavailable')
              parent.meter?.beforeTool()
              return dispatch(
                calls.map(({ name, args }) => ({
                  id: parent.id + '/' + ++index,
                  name,
                  arguments: args,
                })),
                AbortSignal.any([signal, parent.signal]),
                parent.meter,
                snapshot,
              )
            },
          }
        },
        batch(calls, signal, meter) {
          return tools.enqueue(signal, () => dispatch(calls, signal, meter))
        },
        async enqueue(signal, job) {
          signal.throwIfAborted()
          const queued = Promise.withResolvers<never>()
          const cancel = () => queued.reject(signal.reason)
          signal.addEventListener('abort', cancel, { once: true })
          const task = tail.then(() => {
            signal.removeEventListener('abort', cancel)
            signal.throwIfAborted()
            return job()
          })
          tail = task.then(
            () => undefined,
            () => undefined,
          )
          return Promise.race([task, queued.promise])
        },
      }
      async function dispatch(
        calls: readonly ToolCall[],
        signal: AbortSignal,
        meter?: RunMeter,
        nested?: ReadonlyMap<string, Tool>,
      ) {
        signal.throwIfAborted()
        const results: Outcome[] = []
        // Only adjacent reads can share a snapshot. A mutation always drains the queue.
        const pending = new Map<string, Promise<Outcome>>()
        const queue: Promise<Outcome>[] = []
        let running = 0
        async function flush() {
          try {
            results.push(...(await Promise.all(queue)))
          } catch (error) {
            await Promise.allSettled(queue)
            throw error
          }
          queue.length = 0
          running = 0
        }
        for (const call of calls) {
          const tool = registry.get(call.name)
          if (!tool || needsApproval(tool)) {
            await flush()
            pending.clear()
            meter?.beforeTool()
            results.push(await execute(call, signal, meter, nested))
            continue
          }
          const key = call.name + ':' + call.arguments
          const cached = pending.get(key)
          if (cached) {
            queue.push(
              cached.then((value) => {
                const copy = { ...value, id: call.id }
                const page = pages.get(value)
                if (page) pages.set(copy, page)
                return copy
              }),
            )
          } else {
            const task = execute(call, signal, meter, nested)
            pending.set(key, task)
            queue.push(task)
            if (++running === concurrency) await flush()
          }
        }
        await flush()
        if (!nested) await ctx.parallel('tools/complete', results, signal)
        signal.throwIfAborted()
        return results
      }
      ctx.provide('tools', tools)
    },
  }
}
