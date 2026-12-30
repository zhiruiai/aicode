import { rsi, type Plugin, type RsiRevision } from '../../src/index.ts'
import type { Target } from '../compare/broker.ts'
import { trial } from '../compare/trial.ts'
import type { Task } from '../eval/cases.ts'

export async function attempt(
  task: Task,
  policy: RsiRevision | undefined,
  target: Target,
  send: typeof fetch,
) {
  const rules: Record<number, number> = {}
  const steps: string[][] = []
  let isolated = 0
  const trace: Plugin = {
    name: 'trajectory',
    inject: ['tools'],
    apply(ctx) {
      ctx.on('rsi/rule', (_, step, index) => {
        rules[step] = index
      })
      ctx.on('code/probe', (_, _signal, loaded) => {
        if (loaded === 0) isolated++
      })
      ctx.on('agent/batch', (_, _step, calls, results) => {
        steps.push(
          calls.map(
            ({ name }, i) => (ctx.tools.has(name) ? name : 'other') + (results[i]?.ok ? '' : '!'),
          ),
        )
      })
    },
  }

  const row = policy
    ? await trial('focus', task, target, send, [rsi(policy), trace], { pluginFocus: true })
    : await trial('pi', task, target, send, undefined, { observePiFirstEdit: true })
  const {
    status,
    incomplete,
    firstMutationOk,
    firstEdit,
    focusedFiles,
    repeatReads,
    focusReadsBeforeWrite,
    changed,
    repeatedProbes,
    requests,
    input,
    output,
    ms,
  } = row
  // Only this projection can reach the proposer. Exclude task IDs, arguments, grader details and sources.
  const sample = {
    status,
    unmetered: row.unmetered,
    stop: incomplete,
    firstMutationOk,
    firstEdit,
    files: Object.keys(task.files).length,
    finalReply: row.answered ? row.usageByRequest?.at(-1) : undefined,
    focused: focusedFiles,
    rereads: repeatReads,
    rereadFocusedBeforeWrite: focusReadsBeforeWrite,
    changed,
    ...(policy && {
      steps,
      rules,
      isolated,
      probes: (row.probes ?? 0) + (row.cachedProbes ?? 0) - (row.rechecks ?? 0),
    }),
    repeatedProbes,
    requests,
    input,
    output,
    ms,
  }
  return { row, sample }
}
export type Sample = Awaited<ReturnType<typeof attempt>>['sample']
