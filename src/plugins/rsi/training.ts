import { hash } from 'node:crypto'
import { provide, type Plugin } from '../../core/index.ts'
import { rsiRevision, type RsiRevision } from '../rsi.ts'

// Keep generated revisions small. Reviewed programs can use the full runtime limit.
export const proposalRevision = rsiRevision
  .extend({
    program: rsiRevision.shape.program.removeDefault().min(1).max(3),
  })
  .refine(({ program }) => program.some((rule) => rule.prefer || rule.deferProbe))

/** Host-supplied, independently graded attempts. Preserve task and repeat order. */
export interface RsiSample {
  status: string
  firstEdit?: string | null
  repeatedProbes?: number
  rules?: Record<number, number>
  requests: number
  unmetered: number
  input: number
  output: number
  ms: number
}

function objectives(samples: RsiSample[]) {
  const first = samples.filter((r) => r.firstEdit === 'passed').length
  const repeats = samples.every((r) => r.repeatedProbes !== undefined)
    ? samples.reduce((n, r) => n + r.repeatedProbes!, 0)
    : null
  return { first, repeats }
}

export function evaluate(runs: RsiSample[][]) {
  const scores = runs.map((samples) => samples.filter((r) => r.status === 'passed').length)
  const passed = scores.reduce((a, b) => a + b)
  const samples = runs.flat()
  const input = samples.reduce((n, r) => n + r.input, 0)
  const output = samples.reduce((n, r) => n + r.output, 0)
  const tokens = input + output
  const ms = samples.reduce((n, r) => n + r.ms, 0)
  return {
    scores,
    passed,
    ...objectives(samples),
    attempts: samples.length,
    requests: samples.reduce((n, r) => n + r.requests, 0),
    input,
    output,
    tokens,
    tokensPerPass: passed ? tokens / passed : null,
    ms,
    msPerPass: passed ? ms / passed : null,
    runs,
  }
}
export type Evaluation = ReturnType<typeof evaluate>

function costIssue(before: Evaluation, after: Evaluation) {
  if (!after.passed) return 'no-gain'
  if (![before, after].every((e) => Number.isFinite(e.ms) && Number.isFinite(e.tokens)))
    return 'unmeasured'
  // Count failed attempts too. A zero-pass baseline has no comparable unit cost.
  if (after.tokens * before.passed > before.tokens * after.passed) return 'more-tokens'
  if (after.ms * before.passed > before.ms * after.passed) return 'slower'
  if (after.passed === before.passed && after.tokens === before.tokens && after.ms === before.ms)
    return 'no-gain'
  return undefined
}

export function decision(before: Evaluation, after: Evaluation, stage: 'train' | 'held-out') {
  if (
    before.runs.length !== after.runs.length ||
    before.runs.some((row, i) => row.length !== after.runs[i]!.length)
  )
    throw Error('Unmatched RSI attempts')
  if (!after.runs.flat().some((r) => r.rules && Object.keys(r.rules).length)) return 'inactive'
  const delta = after.scores.map((n, i) => n - before.scores[i]!)
  if (delta.some((n) => n < 0)) return 'regression'
  if (before.repeats === null || after.repeats === null) return 'unmeasured'
  if (after.first < before.first) return 'first-edit-regression'
  if (after.repeats > before.repeats) return 'more-repeated-probes'
  if (after.first === before.first && after.repeats === before.repeats) return 'no-target-gain'
  if (stage === 'train') {
    const gains = after.runs.filter((row, i) => {
      const a = objectives(before.runs[i]!)
      const b = objectives(row)
      return (
        b.first >= a.first &&
        b.repeats! <= a.repeats! &&
        (b.first > a.first || b.repeats! < a.repeats!)
      )
    })
    if (gains.length < 2) return 'too-narrow'
  }
  const issue = costIssue(before, after)
  if (issue) return issue
  const verdict = stage === 'train' ? 'accept' : 'review'
  if (!before.passed) return verdict
  // Reuse matched task/repeat pairs. One unusually costly run must not decide promotion.
  for (const [task, samples] of before.runs.entries()) {
    for (const index of samples.keys()) {
      const omit = (e: Evaluation) =>
        evaluate(e.runs.map((row, i) => (i === task ? row.toSpliced(index, 1) : row)))
      if (costIssue(omit(before), omit(after))) return 'unstable-cost'
    }
  }
  return verdict
}
declare module 'cordis' {
  interface Context {
    trainRsi(): Promise<RsiRevision>
  }
}

interface Training {
  initial: RsiRevision
  generations: number
  measure(policy: RsiRevision, generation: number): Promise<RsiSample[][]>
  propose(policy: RsiRevision, training: Evaluation, feedback: object[]): Promise<unknown>
  log?(entry: object): void
}
const digest = (revision: unknown) => hash('sha256', JSON.stringify(revision))

/** An opt-in trainer with no access to the holdout, application model or workspace. */
export function rsiTrainer({
  initial,
  generations,
  measure,
  propose,
  log = () => {},
}: Training): Plugin {
  if (!Number.isInteger(generations) || generations < 1 || generations > 5)
    throw Error('Use 1..5 generations')
  async function score(policy: RsiRevision, generation: number) {
    const runs = await measure(structuredClone(policy), generation)
    if (
      runs.length < 2 ||
      runs.some(
        (row) =>
          !row.length ||
          row.some(
            (s) =>
              s.unmetered !== 0 ||
              s.firstEdit === undefined ||
              ![s.input, s.output, s.ms, s.requests, s.repeatedProbes].every(
                (n) => n !== undefined && Number.isFinite(n) && n >= 0,
              ) ||
              !s.requests,
          ),
      )
    )
      throw Error('Incomplete RSI training scores')
    return evaluate(runs)
  }
  return provide('trainRsi', async () => {
    let policy = rsiRevision.parse(initial)
    let training = await score(policy, 0)
    const decisions: object[] = []
    const seen = new Set([digest(policy)])
    log({ stage: 'train', generation: 0, policy, training })
    for (let generation = 1; generation <= generations; generation++) {
      const improvable = training.runs.filter((row) =>
        row.some((r) => r.firstEdit !== 'passed' || r.repeatedProbes),
      )
      if (improvable.length < 2) {
        log({
          stage: 'stop',
          reason: 'fewer than two tasks with room for first-edit or probe gains',
        })
        break
      }
      const proposed = await propose(
        structuredClone(policy),
        structuredClone(training),
        structuredClone(decisions),
      )
      const candidate = proposalRevision.safeParse(proposed).data
      const next =
        candidate && !seen.has(digest(candidate)) ? await score(candidate, generation) : undefined
      const verdict = next ? decision(training, next, 'train') : candidate ? 'duplicate' : 'invalid'
      const entry = { generation, parent: digest(policy), candidate, verdict }
      log({ stage: 'train', ...entry, training: next })
      decisions.push({
        generation,
        verdict,
        // Describe rejected actions without putting a complete rejected answer back in context.
        actions: candidate?.program.map((r) => [r.when, r.prefer, !!r.deferProbe]),
        scores: next?.scores,
        first: next?.first,
        repeats: next?.repeats,
        tokens: next?.tokens,
        ms: next?.ms,
      })
      if (candidate && next) {
        seen.add(digest(candidate))
        if (verdict === 'accept') {
          policy = candidate
          training = next
        }
      }
    }

    return policy
  })
}
