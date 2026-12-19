import type { Context } from 'cordis'
import { z } from 'zod'
import type { RunMeter } from '../meter.ts'
import type { Strategy } from './evolution.ts'

export const repair = z.strictObject({
  inspect: z.enum(['read', 'search', 'code', 'lsp']),
  change: z.enum(['edit', 'write', 'rename']),
})
type Repair = z.output<typeof repair>

export function sameRepair(a?: Repair, b?: Repair) {
  return a?.inspect === b?.inspect && a?.change === b?.change
}

export interface Trace {
  prior: Strategy[]
  meter?: RunMeter
  legacy?: boolean
  failed?: string
  inspect?: Repair['inspect']
  change?: Repair['change']
  attempt?: { check: string; repair: Repair }
}

// Only a failed built-in check followed by a successful inspection, mutation
// and a fresh pass of that same check qualifies. Never retain arguments or output.
export function repairs(ctx: Context, list: () => Strategy[]) {
  const traces = new WeakMap<AbortSignal, Trace>()
  function start(signal: AbortSignal, legacy = false, meter?: RunMeter) {
    if (traces.has(signal)) return
    try {
      traces.set(signal, { prior: list(), legacy, meter: meter?.steps === 0 ? meter : undefined })
    } catch (error) {
      traces.set(signal, { prior: [], legacy: true })
      ctx.logger.warn('Could not load verification history', error)
    }
  }
  ctx.on('agent/open', (signal, { meter }) => start(signal, false, meter))
  ctx.on('tool/end', ({ name }, result, signal) => {
    const trace = signal && traces.get(signal)
    if (!trace || !result.ok) return
    if (result.access === 'write') trace.attempt = undefined
    if (!trace.failed) return
    if (result.access === 'read') trace.inspect ??= repair.shape.inspect.safeParse(name).data
    if (result.access === 'write')
      trace.change = trace.inspect && repair.shape.change.safeParse(name).data
  })
  return {
    check(name: string, ok: boolean, signal?: AbortSignal, verified?: boolean) {
      // Older SDKs first identify the task on a check. They can confirm a
      // sequence but lack the full tool history required for repairs.
      if (signal) start(signal, true)
      const trace = verified && signal && traces.get(signal)
      if (trace && !trace.legacy && signal && (!ok || trace.failed === name)) {
        const { prior, meter, failed, inspect, change } = trace
        // A retry closes the incident even if it recovered on its own.
        const attempt =
          failed === name && inspect && change
            ? { check: name, repair: { inspect, change } }
            : undefined
        traces.set(signal, { prior, meter, failed: ok ? undefined : name, attempt })
      }
      return ok
    },
    snapshot(signal?: AbortSignal) {
      return signal && traces.get(signal)
    },
  }
}
