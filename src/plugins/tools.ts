import { confirm, type Approval } from './approval.ts'
import type { Context } from 'cordis'
import type { Tool, ToolCall, ToolSpec } from '../contracts.ts'
import type { RunMeter } from '../meter.ts'
import { type Plugin, provide } from '../core/index.ts'
import { clip, errorText, positive } from '../shared.ts'

export interface Outcome {
  id: string
  content: string
  ok: boolean
  access?: Tool['access']
}

interface Toolkit {
  add(tool: Tool): () => void
  specs(): readonly ToolSpec[]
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
    'tool/end'(call: ToolCall, result: Outcome, signal?: AbortSignal): void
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

export type ToolApproval = Approval<Readonly<ToolCall>>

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
      const allowed = (tool: Tool) =>
        (!tool.requiresApproval || !!approveTool) &&
        ctx.policy.allows(tool) &&
        (!selectTool || selectTool(tool.name)) &&
        !ctx.bail('tool/deny', tool)
      const needsApproval = (tool: Tool) => tool.access !== 'read' || tool.requiresApproval

      async function execute(
        call: ToolCall,
        signal: AbortSignal,
        meter?: RunMeter,
      ): Promise<Outcome> {
        signal.throwIfAborted()
        const { name, id } = call
        const tool = registry.get(name)
        if (!tool || !allowed(tool))
          return { id, ok: false, content: 'Error: tool unavailable or denied' }
        ctx.emit('tool/start', call)
        let result: Outcome
        let dispatched = false
        try {
          const args: unknown = JSON.parse(call.arguments)
          if (needsApproval(tool) && approveTool)
            await confirm(approveTool, { ...call }, signal, 'Tool denied by operator')
          if (tool.access === 'write') await ctx.parallel('tool/before', call, signal)
          if (tool.access !== 'read') {
            ctx.emit('tool/dispatch', call, tool.access, signal)
            dispatched = true
          }
          const content = await tool.execute(args, { signal, meter })
          result = { id, ok: true, content: clip(content, 24000), access: tool.access }
        } catch (error) {
          result = { id, ok: false, content: 'Error: ' + clip(errorText(error), 6000) }
          if (dispatched) result.access = tool.access
        }
        signal.throwIfAborted()
        ctx.emit('tool/end', call, result, signal)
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
        specs() {
          return Array.from(registry.values())
            .filter(allowed)
            .map(({ name, description, parameters }) => ({ name, description, parameters }))
        },
        async batch(calls, signal, meter) {
          signal.throwIfAborted()
          const queued = Promise.withResolvers<never>()
          const cancel = () => queued.reject(signal.reason)
          signal.addEventListener('abort', cancel, { once: true })
          const task = tail.then(() => {
            signal.removeEventListener('abort', cancel)
            return dispatch(calls, signal, meter)
          })
          tail = task.then(
            () => undefined,
            () => undefined,
          )
          return Promise.race([task, queued.promise])
        },
      }
      async function dispatch(calls: readonly ToolCall[], signal: AbortSignal, meter?: RunMeter) {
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
            if (meter && meter.remaining <= 0)
              throw new RangeError('Token budget exhausted before tool execution')
            results.push(await execute(call, signal, meter))
            continue
          }
          const key = call.name + ':' + call.arguments
          const cached = pending.get(key)
          if (cached) {
            queue.push(cached.then((value) => ({ ...value, id: call.id })))
          } else {
            const task = execute(call, signal, meter)
            pending.set(key, task)
            queue.push(task)
            if (++running === concurrency) await flush()
          }
        }
        await flush()
        await ctx.parallel('tools/complete', results, signal)
        signal.throwIfAborted()
        return results
      }
      ctx.provide('tools', tools)
    },
  }
}
