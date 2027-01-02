import { batchEdits, rsi, type Plugin, type RsiRevision } from '../../src/index.ts'
import { verifiedProbe } from '../../src/plugins/code/examples.ts'
import { codeOperation } from '../../src/plugins/code/tools.ts'
import { toolArgs } from '../../src/shared.ts'
import type { broker, Target } from '../compare/broker.ts'
import { trial } from '../compare/trial.ts'
import type { Task } from '../eval/cases.ts'
import { taskFingerprint } from './split.ts'

/** Pair the first saved artifact with broker receipts, never an SSE header or an estimate. */
export function creationEvidence(
  firstWriteMs: number | null,
  usage: Awaited<ReturnType<typeof broker>>['usageByRequest'],
  truncations = 0,
) {
  if (!usage.length || usage.includes(null)) throw Error('Incomplete creation usage')
  return {
    firstWriteMs,
    truncations: Math.max(truncations, usage.filter((u) => u?.truncated).length),
    reasoningTokens: usage[0]?.reasoningTokens,
    outputs: usage.map((u) => ({ tokens: u!.output, cut: !!u!.truncated })),
  }
}

export async function attempt(
  task: Task,
  policy: RsiRevision | undefined,
  target: Target,
  send: typeof fetch,
) {
  const rules: Record<number, number> = {}
  const steps: string[][] = []
  let isolated = 0
  let confirmed = 0
  let earlyRule: boolean | undefined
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
      ctx.on('code/edited', () => {
        confirmed = 0
      })
      ctx.on('tool/end', (call, result) => {
        if (call.name === 'code' && result.ok && result.content === verifiedProbe) confirmed++
      })
      ctx.on('agent/batch', (_, _step, calls, results) => {
        if (calls.some((c) => ['edit', 'write', 'rename'].includes(c.name)))
          earlyRule ??= Object.keys(rules).length > 0
        steps.push(
          calls.map((call, i) => {
            const name = ctx.tools.has(call.name) ? call.name : 'other'
            // Only a schema-defined operation may enter the anonymous trajectory.
            const op = name === 'code' && codeOperation.safeParse(toolArgs(call)?.op).data
            return (op ? 'code.' + op : name) + (results[i]?.ok ? '' : '!')
          }),
        )
      })
    },
  }

  const row = policy
    ? await trial('focus', task, target, send, [batchEdits(), rsi(policy), trace], {
        pluginFocus: !policy.focus,
        sharedFocus: policy.focus,
      })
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
  // The trainer strips the matching key before proposing. Never include arguments or sources.
  const sample = {
    taskHash: taskFingerprint(task),
    status,
    finalCode: row.finalCode,
    unmetered: row.unmetered,
    stop: incomplete,
    firstMutationOk,
    firstEdit,
    firstEditRequest: row.firstEditRequest,
    files: Object.keys(task.files).length,
    finalReply: row.answered ? row.usageByRequest?.at(-1) : undefined,
    focused: focusedFiles,
    rereads: repeatReads,
    savedReads: row.readsOfSavedVersion,
    rereadFocusedBeforeWrite: focusReadsBeforeWrite,
    changed,
    ...(policy && {
      steps,
      earlyRule: earlyRule ?? false,
      rules,
      isolated,
      confirmed,
      standalone: row.usageByRequest?.filter((u) => u?.probeOnlyAfterEdit).length,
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
