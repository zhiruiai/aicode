import { randomUUID } from 'node:crypto'
import type { Plugin } from '../core/index.ts'
import { clip, errorText } from '../shared.ts'
import { CommandExitError, commandTool } from './command.ts'

declare module 'cordis' {
  interface Events {
    'verification/current'(): string | undefined
    'verification/start'(signal: AbortSignal): void
    'verification/matches'(candidate: readonly string[]): boolean
    'verification/advice'(
      argv: readonly string[],
    ): ((output: string) => string | undefined) | undefined
    'verification/end'(
      ok: boolean,
      argv: readonly string[],
      signal?: AbortSignal,
      executed?: boolean,
      verifier?: string,
      failure?: string,
    ): void
  }
}

// The user selects the command. Model arguments can never change its argv.
export function verification(root: string, argv: readonly string[], sandbox?: string): Plugin {
  const [program, ...args] = argv
  if (!program) throw new Error('Expected a verification command')
  const check = commandTool(root, { sandbox })
  return {
    name: 'verification',
    apply(ctx) {
      // Invalidate on restart and possible mutations in any session. Only this
      // opaque ID goes into the draft, never the command or sandbox settings.
      let generation = randomUUID()
      let mutating: AbortSignal | undefined
      let dispatched = generation
      ctx.on('verification/current', () => generation)
      const matches = (candidate: readonly string[]) =>
        candidate.length === args.length + 1 &&
        candidate[0] === program &&
        args.every((arg, i) => candidate[i + 1] === arg)
      ctx.on('verification/matches', matches)
      const pending = new WeakMap<
        AbortSignal,
        true | { ok: boolean; report: string; generation: string }
      >()
      const checked = new WeakMap<AbortSignal, string>()
      const outdated = (signal: AbortSignal) =>
        checked.has(signal) && checked.get(signal) !== generation
      ctx.on('tool/dispatch', (call, access, signal) => {
        const hostCommand = access === 'exec' && call.name === 'run' && ctx.get('commandPolicy')
        if (hostCommand && sandbox) return // The container's workspace is read-only.
        mutating = signal
        dispatched = generation = randomUUID()
        // The built-in runner reports actual executions separately from denials.
        if (access === 'exec' && !hostCommand) pending.set(signal, true)
      })
      ctx.on('tool/end', (_, result, signal) => {
        if (signal === mutating) mutating = undefined
        if (signal && result.ok && result.access === 'write') pending.set(signal, true)
      })
      ctx.on('command/end', (ok, candidate, signal, report) => {
        if (sandbox) return
        // A nonzero exit can leave changes. Reuse a real check only if it was
        // the last mutation of the batch, never a launch error or denial.
        pending.set(
          signal,
          report && matches(candidate) ? { ok, report, generation: dispatched } : true,
        )
      })
      ctx.on('code/renamed', (_, signal) => {
        pending.set(signal, true)
      })
      ctx.on('process/exit', (signal) => {
        generation = randomUUID()
        pending.set(signal, true)
      })
      const failures = new WeakMap<AbortSignal, string>()
      ctx.on('prompt/extend', (notes) => {
        notes.push(
          'Project checks follow edits and host commands. Once checks pass and requirements are met, report the result.',
        )
      })
      const run = async (signal: AbortSignal) => {
        const last = pending.get(signal)
        pending.delete(signal)
        // A resume check can start while a peer is awaiting file approval.
        // That observation cannot certify the state after the mutation.
        const verifier =
          (mutating && !mutating.aborted) || ctx.get('processes')?.busy()
            ? randomUUID()
            : generation
        const manual = last && last !== true && last.generation === verifier ? last : undefined
        let executed = true
        let error: string | undefined
        let output: string | undefined
        if (manual) {
          if (!manual.ok) error = manual.report
        } else {
          try {
            if (ctx.bail('tool/deny', check)) throw Error('Project check disabled in this mode')
            ctx.emit('verification/start', signal)
            output = await check.execute({ program, args }, { signal })
          } catch (cause) {
            signal.throwIfAborted()
            executed = cause instanceof CommandExitError
            error = errorText(cause)
          }
        }
        if (error === undefined) {
          failures.delete(signal)
          checked.set(signal, verifier)
        } else {
          checked.delete(signal)
          failures.set(signal, 'Verification failed: ' + clip(error, 3000))
        }
        // Manual runs already emitted command/end. Tasks also need a receipt.
        if (!manual || ctx.get('tasks'))
          ctx.emit(
            'verification/end',
            !failures.has(signal),
            [program, ...args],
            signal,
            executed,
            verifier,
            failures.get(signal),
          )
        if (manual) return ''
        const advice = output && ctx.bail('verification/advice', argv)?.(output)
        return failures.get(signal) ?? 'Verification passed.' + (advice ? '\n' + advice : '')
      }
      ctx.on('agent/start', async (signal, _notes, data) => {
        const tasks = ctx.get('tasks')
        if (!tasks) return
        await tasks.resuming(signal)
        const action = tasks.resumeCheck(signal, generation)
        if (action === 'reuse') {
          // A peer may still invalidate this receipt while the model is answering.
          checked.set(signal, generation)
          data?.push('Project check passed before interruption. No fresh run.')
        } else if (action === 'run')
          data?.push(
            ctx.bail('tool/deny', check)
              ? 'Project check skipped in this mode.'
              : await run(signal),
          )
      })
      const stale = (signal: AbortSignal) =>
        pending.has(signal) || ctx.get('tasks')?.needsStageCheck(signal, generation)
      ctx.on('tools/complete', async (results, signal) => {
        if (!stale(signal) || ctx.get('processes')?.busy(signal)) return
        const message = await run(signal)
        const target =
          results.findLast((r) => r.access === 'write' || r.access === 'exec') ?? results.at(-1)
        if (target && message) target.content += '\n' + message
      })
      ctx.on('agent/finalize', async (signal) => {
        if (outdated(signal)) pending.set(signal, true)
        if (!stale(signal)) return
        // Serialize a final check with any in-flight workspace mutation.
        // No tool is invoked. tools/complete rechecks only a stale receipt.
        await ctx.get('tools')?.batch([], signal)
        if (stale(signal) || outdated(signal))
          throw Error('Workspace changed during the final check')
      })
      ctx.on('agent/block', (signal) => failures.get(signal))
    },
  }
}
