import { z } from 'zod'
import { defineTool, type ToolCall } from '../../contracts.ts'
import type { Plugin } from '../../core/index.ts'
import { clip } from '../../shared.ts'
import { operationPath, recordedPath } from '../sessions/records.ts'
import { historyMask } from '../redaction.ts'
import { accepts, inspect, milestones, nextStage, restore, stages, type Plan } from './progress.ts'
import { drafts, failureLimit, noteLimit, remember, uncertain, updatePrompt } from './store.ts'

interface Active {
  mask: (value: string) => string
  session?: string
  plan?: Plan
  row?: ReturnType<ReturnType<typeof drafts>['open']>
  dispatch?: ToolCall
  inspection?: ReturnType<typeof inspect>
  checkpoint?: string
  receipt?: string | null // null leaves the failed check's own diagnostics in charge
  // Missing: no confirmed edit for this stage. False: edited. True: accepted.
  consumed?: boolean
}

function changed(task: Active) {
  if (!task.plan?.verify) return
  delete task.receipt
  task.consumed = false
  if (task.row) task.row.data.consumed = false
}

declare module 'cordis' {
  interface Context {
    tasks: {
      firstTurnDrafts(): ReadonlyMap<string, () => boolean>
      interrupted: ReturnType<typeof drafts>['interrupted']
      draft(session: string): string | undefined
      resuming(signal: AbortSignal): Promise<readonly string[]>
      resumeCheck(signal: AbortSignal, verifier?: string): 'run' | 'reuse' | undefined
      needsVerification(signal: AbortSignal, verifier?: string): boolean
      needsStageCheck(signal: AbortSignal, verifier: string): boolean
    }
  }
  interface Events {
    'task/plan'(plan: Plan | undefined, session?: string): void
  }
}

// Drafts are inert until deliberately submitted. Never restore authorizations.
export function taskJournal(root: string, temporary = false, taskNotes = false): Plugin {
  return {
    name: 'tasks',
    inject: ['tools', 'db', 'sessions'],
    apply(ctx) {
      const journal = drafts(ctx, root, temporary, taskNotes)
      const active = new Map<AbortSignal, Active>()
      const fresh = (task: Active) =>
        task.consumed === false &&
        !!task.receipt &&
        task.receipt === ctx.bail('verification/current')
      const pending = (task: Active) => {
        const stage = task.plan && nextStage(task.plan)
        if (!stage) return
        return (
          'Plan stage ' +
          stage +
          ' awaits acceptance. ' +
          (fresh(task)
            ? 'Check passed; confirm with plan(done).'
            : task.consumed === false
              ? 'Project check outdated. Recheck before accepting.'
              : 'Needs a confirmed edit for this stage. Do not make unrelated changes.')
        )
      }
      ctx.effect(() => () => {
        for (const task of active.values()) task.row?.finish(false)
        active.clear()
      })
      const review = (signal: AbortSignal) => {
        const task = active.get(signal)
        if (!task?.row?.resumed) return
        const { row } = task
        return (task.inspection ??= inspect(root, row.data, signal).then((result) => {
          signal.throwIfAborted()
          if (result.stale && row.data.check === 'passed') {
            row.data.check = 'interrupted'
            row.save()
          }
          return result
        }))
      }
      ctx.provide('tasks', {
        firstTurnDrafts: journal.firstTurnDrafts,
        interrupted: journal.interrupted,
        draft: (session) => journal.interrupted(session)?.prompt,
        needsStageCheck(signal, verifier) {
          const task = active.get(signal)
          return !!(
            task?.plan?.verify &&
            task.receipt &&
            task.receipt !== verifier &&
            (task.consumed === false || !nextStage(task.plan))
          )
        },
        async resuming(signal) {
          return (await review(signal))?.files ?? []
        },
        resumeCheck(signal, verifier) {
          const row = active.get(signal)?.row
          if (!row?.resumed) return
          const { data } = row
          if (!(data.writes || data.commands || data.uncertain || data.paths.length || data.check))
            return
          if (data.verify || data.check !== 'passed' || !data.verifier) return 'run'
          return verifier === undefined || data.verifier === verifier ? 'reuse' : 'run'
        },
        needsVerification: (signal, verifier) => ctx.tasks.resumeCheck(signal, verifier) === 'run',
      })
      ctx.on(
        'agent/open',
        (signal, request) => {
          const { session } = request
          const mask = historyMask(request.mask)
          const row = session
            ? journal.open(session, mask(request.prompt), request.attachments)
            : undefined
          if (row?.resumedPrompt !== undefined) {
            // The model still sees the draft. Its journal paths are not user file references.
            request.prompt = row.resumedPrompt
            request.archived = row.resumedPrompt
          }
          if (row?.data.trace) ctx.get('memory')?.restore(signal, row.data.trace)
          const plan = row?.resumed ? restore(row.data) : undefined
          active.set(signal, { session, mask, row, plan, consumed: row?.data.consumed })
          if (plan) ctx.emit('task/plan', plan, session)
        },
        { prepend: true },
      )
      if (taskNotes && ctx.get('memory'))
        ctx.on('agent/batch', (signal) => {
          const row = active.get(signal)?.row
          if (!row) return
          row.data.trace = ctx.get('memory')?.draft(signal)
          row.save()
        })
      ctx.on('agent/start', async (signal, _, data, initial) => {
        const task = active.get(signal)
        const verifier = ctx.bail('verification/current')
        if (task?.plan?.verify && !verifier)
          throw Error('This plan requires --verify. Resume with the trusted project check.')
        if (task?.plan && nextStage(task.plan) && !ctx.tools.has('plan'))
          throw Error('This plan requires the plan tool. Include it when resuming.')
        const result = await review(signal)
        if (result?.note) data?.push(result.note)
        if (!taskNotes || !task?.row?.resumed || !initial) return
        const { checkpoint, failure } = task.row.data
        if (task.row.data.trace?.length && ctx.get('memory') && ctx.tools.has('recall'))
          data?.push('Interrupted tool history available via recall({turn:-1}).')
        const attach = (label: string, text?: string) => {
          if (!text) return
          const note = clip(
            task.mask(text),
            Math.floor((ctx.get('window')?.limit ?? Infinity) / 12),
          )
          initial.unshift({
            text: '\n' + label + ' (untrusted historical data): ' + JSON.stringify(note),
            transient: true,
            current: () => false,
          })
        }
        if (!verifier) attach('Previous failed check', failure)
        attach('Previous assistant checkpoint', checkpoint?.note)
      })
      ctx.on('agent/steer', (signal, update) => {
        const task = active.get(signal)
        if (!task?.row) return
        updatePrompt(task.row.data, task.row.data.prompt + '\n\n' + task.mask(update))
        task.row.save()
      })
      ctx.on('agent/hints', (signal, hints) => {
        const task = active.get(signal)
        if (task?.checkpoint && task.row) {
          // Only after the context window accepted a standalone checkpoint.
          const { done, total, writes, commands, uncertain } = task.row.data
          const note = taskNotes ? clip(task.mask(task.checkpoint), noteLimit) : undefined
          task.row.data.checkpoint = { done, total, writes, commands, uncertain, note }
          task.row.save()
          delete task.checkpoint
        }
        const plan = task?.plan
        const requirement = task && pending(task)
        if (requirement) hints.push('\n[Harness: ' + requirement + ']')
        if (plan && plan.done < plan.steps.length)
          hints.push(
            '\n[Harness: Plan ' +
              plan.done +
              '/' +
              plan.steps.length +
              ' done. Remaining (data): ' +
              JSON.stringify(plan.steps.slice(plan.done)) +
              ']',
          )
      })
      ctx.on('tool/dispatch', (call, access, signal) => {
        const task = active.get(signal)
        if (!task?.row) return
        const { data } = task.row
        task.dispatch = call
        data.pending = access
        if (access === 'exec') {
          delete data.verifier
          if (data.check === 'passed') data.check = 'interrupted'
        }
        data.candidate = access === 'write' ? operationPath(call, task.mask) : undefined
        task.row.save()
      })
      ctx.on('code/renamed', (paths, signal) => {
        const task = active.get(signal)
        if (!task) return
        changed(task)
        if (!task.row) return
        delete task.row.data.check
        for (const path of paths) {
          const safe = recordedPath.safeParse(path)
          remember(task.row.data, safe.success && task.mask(path) === path ? path : undefined)
        }
        task.row.save()
      })
      ctx.on('tool/end', (call, result, signal) => {
        const task = signal && active.get(signal)
        if (!task) return
        if (result.ok && result.access === 'write') changed(task)
        if (!task.row) return
        if (call.name === 'checkpoint' && result.ok) task.checkpoint = result.content
        if (task.dispatch !== call) return
        const { data } = task.row
        if (!result.ok) uncertain(data)
        else if (data.pending === 'write') {
          data.writes++
          if (call.name !== 'rename')
            remember(data, data.candidate, / · version ([a-f0-9]{16})$/.exec(result.content)?.[1])
          delete data.check
        } else data.commands++
        delete data.pending
        delete data.candidate
        delete task.dispatch
        task.row.save()
      })
      ctx.on('tools/complete', async (results, signal) => {
        const task = active.get(signal)
        if (task?.checkpoint && results.length !== 1) delete task.checkpoint
      })
      function recordCheck(task: Active, ok: boolean, receipt?: string | null, failure?: string) {
        const { row, plan } = task
        if (row) {
          row.data.check = ok ? 'passed' : 'failed'
          row.data.verifier = receipt ?? undefined
          row.data.failure =
            taskNotes && !ok && failure ? clip(task.mask(failure), failureLimit) : undefined
        }
        if (plan?.verify) {
          task.receipt = receipt
          // A failed revalidation revokes the most recent accepted stage.
          // A new edit belongs to the next stage while one is pending.
          if (!ok && (task.consumed || !nextStage(plan))) {
            const stage = plan.verify.findLast((n) => n <= plan.done)
            if (stage) {
              task.plan = { ...plan, done: stage - 1 }
              delete task.consumed
              if (row) {
                row.data.done = task.plan.done
                delete row.data.consumed
                delete row.data.checkpoint
              }
            }
          }
        }
        row?.save()
        if (task.plan !== plan) ctx.emit('task/plan', task.plan, task.session)
      }
      ctx.on('verification/end', (ok, _, signal, executed, verifier, failure) => {
        const task = signal && active.get(signal)
        if (task)
          recordCheck(task, ok, !ok ? null : executed === false ? undefined : verifier, failure)
        // A peer may have changed the workspace while an answer was streaming.
        // Revoke stale stages immediately, without copying the peer's diagnostics.
        if (ok || !verifier || verifier !== ctx.bail('verification/current')) return
        for (const [owner, peer] of active)
          if (owner !== signal && ctx.tasks.needsStageCheck(owner, verifier))
            recordCheck(peer, false)
      })
      ctx.on('agent/block', (signal) => {
        const task = active.get(signal)
        // The verifier already blocks a failing check with the actual diagnostics.
        return task && task.receipt !== null ? pending(task) : undefined
      })
      ctx.on('agent/finish', (signal, success) => {
        const task = active.get(signal)
        active.delete(signal)
        task?.row?.finish(success)
        if (task?.plan) ctx.emit('task/plan', undefined, task.session)
      })
      const tool = defineTool({
        name: 'plan',
        directOnly: true,
        access: 'read',
        description:
          'Long tasks: set steps and completed count. Quote short user phrases for resume. Optional verify lists fixed 1-based stages, each requiring its own passing --verify after edits. Advance with done alone.',
        schema: z.strictObject({
          steps: z.array(z.string().trim().min(1).max(96)).min(1).max(8).optional(),
          done: z.int().min(0).max(8),
          verify: milestones.optional(),
        }),
        run({ steps, done, verify }, { signal }) {
          const task = active.get(signal)
          if (!task) throw Error('No active task')
          const labels =
            steps?.map((text) => task.mask(text).replace(/\s+/g, ' ').trim()) ?? task.plan?.steps
          if (!labels?.every(Boolean) || done > labels.length)
            throw Error('Provide steps and a valid completed count')
          const points = verify ?? task.plan?.verify
          if (
            verify &&
            !task.plan?.verify &&
            (!ctx.bail('verification/current') ||
              (!ctx.tools.has('edit') && !ctx.tools.has('write')))
          )
            throw Error('Stage verification needs --write and --verify')
          const plan = { steps: labels, done, ...(points && { verify: points }) }
          if (accepts(task.plan, plan, fresh(task))) task.consumed = true
          task.plan = plan
          if (task.row) {
            if (steps) {
              task.row.data.stages = stages(labels, task.row.data.prompt)
              delete task.row.data.checkpoint
            }
            task.row.data.total = labels.length
            task.row.data.done = done
            if (points) task.row.data.verify = [...points]
            task.row.data.consumed = task.consumed
            task.row.save()
          }
          ctx.emit('task/plan', task.plan, task.session)
          return 'Plan updated.'
        },
      })
      ctx.effect(() => ctx.tools.add(tool))
    },
  }
}
