import { hash } from 'node:crypto'
import { provide, type Plugin } from '../../core/index.ts'
import { rsiRevision, type RsiRevision } from '../rsi.ts'

// Keep generated revisions small. Reviewed programs can use the full runtime limit.
export const proposalRevision = rsiRevision
  .extend({
    program: rsiRevision.shape.program.removeDefault().min(1).max(3),
  })
  .refine(({ program }) => program.some((rule) => rule.prefer || rule.deferProbe || rule.generate))

/** Host-supplied, independently graded attempts. Preserve task and repeat order. */
export interface RsiSample {
  status: string
  finalCode?: string | null
  firstEdit?: string | null
  firstMutationOk?: boolean | null
  firstEditRequest?: number | null
  earlyRule?: boolean
  rereads?: number
  savedReads?: number
  taskHash?: string
  /** The host grades the saved artifact independently of the model's reply. */
  creation?: {
    firstWriteMs: number | null
    truncations: number
    reasoningTokens?: number
    outputs?: { tokens: number; cut: boolean }[]
  }
  repeatedProbes?: number
  confirmed?: number
  standalone?: number
  rules?: Record<number, number>
  requests: number
  unmetered: number
  input: number
  output: number
  ms: number
}

// Legacy hosts may omit a metric, but never mix measured and missing samples.
function consistentEvidence(samples: RsiSample[]) {
  const code = samples.some((s) => s.finalCode !== undefined)
  const probes = samples.some((s) => s.standalone !== undefined || s.confirmed !== undefined)
  const edits = samples.some((s) => s.firstMutationOk !== undefined || s.earlyRule !== undefined)
  const reads = (['rereads', 'savedReads'] as const).filter((k) =>
    samples.some((s) => s[k] !== undefined),
  )
  return samples.every(
    (s) =>
      (!code || s.finalCode != null) &&
      (s.creation === undefined || validCreation(s)) &&
      reads.every((k) => Number.isSafeInteger(s[k]) && s[k]! >= 0) &&
      (!edits ||
        (typeof s.earlyRule === 'boolean' &&
          (s.firstMutationOk === null || typeof s.firstMutationOk === 'boolean') &&
          (s.firstEditRequest === null ||
            (Number.isSafeInteger(s.firstEditRequest) &&
              s.firstEditRequest! > 0 &&
              s.firstEditRequest! <= s.requests)))) &&
      (!probes ||
        [s.confirmed, s.standalone].every(
          (n) => n !== undefined && Number.isSafeInteger(n) && n >= 0,
        )),
  )
}

function validCreation(s: RsiSample) {
  if (!s.creation) return false
  const { firstWriteMs, truncations, reasoningTokens, outputs } = s.creation
  return (
    (!outputs ||
      (outputs.length === s.requests &&
        outputs.every(
          (o) => Number.isSafeInteger(o.tokens) && o.tokens >= 0 && typeof o.cut === 'boolean',
        ) &&
        outputs.filter((o) => o.cut).length <= truncations &&
        outputs.reduce((n, o) => n + o.tokens, 0) === s.output)) &&
    Number.isSafeInteger(truncations) &&
    truncations >= 0 &&
    truncations <= s.requests &&
    (reasoningTokens === undefined ||
      (Number.isSafeInteger(reasoningTokens) &&
        reasoningTokens >= 0 &&
        reasoningTokens <= s.output)) &&
    (firstWriteMs === null
      ? s.firstEdit === null && s.status !== 'passed'
      : s.firstEdit != null &&
        Number.isFinite(firstWriteMs) &&
        firstWriteMs >= 0 &&
        firstWriteMs <= s.ms)
  )
}

function objectives(samples: RsiSample[]) {
  const requests = samples.reduce((n, r) => n + r.requests, 0)
  const first = samples.filter((r) => r.firstEdit === 'passed').length
  const code = samples.every((r) => r.finalCode != null)
    ? samples.filter((r) => r.finalCode === 'passed').length
    : null
  // Pi and older SDK callers may not supply probe evidence.
  const count = (key: 'repeatedProbes' | 'confirmed' | 'standalone' | 'rereads' | 'savedReads') =>
    samples.every((r) => r[key] !== undefined) ? samples.reduce((n, r) => n + r[key]!, 0) : null
  const confirmed = count('confirmed')
  const checked = confirmed === null ? null : samples.filter((r) => r.confirmed).length
  return {
    requests,
    first,
    clean: samples.filter(cleanEdit).length,
    rereads: count('rereads'),
    savedReads: count('savedReads'),
    truncations: samples.reduce((n, s) => n + (s.creation?.truncations ?? 0), 0),
    writeMs: samples.reduce((n, s) => n + (s.creation?.firstWriteMs ?? 0), 0),
    code,
    repeats: count('repeatedProbes'),
    confirmed,
    checked,
    standalone: count('standalone'),
  }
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

// An edit and the final answer already require two requests. A separate
// check need not have been reusable for the replacement to improve on it.
function canFold(sample: RsiSample) {
  return !!sample.standalone && sample.requests > 2
}

function cleanEdit(sample: RsiSample) {
  return sample.firstEdit === 'passed' && sample.firstMutationOk === true
}

function canImprove(sample: RsiSample) {
  return (
    !!sample.creation ||
    sample.status !== 'passed' ||
    sample.firstEdit !== 'passed' ||
    sample.firstMutationOk === false ||
    !!sample.rereads ||
    !!sample.savedReads ||
    (sample.firstEditRequest ?? 0) > 1 ||
    !!sample.repeatedProbes ||
    canFold(sample)
  )
}

function costIssue(before: Evaluation, after: Evaluation, remaining = 0) {
  // The most optimistic continuation passes every remaining attempt for free.
  const best = after.passed + remaining
  if (!best) return 'no-gain'
  if (![before, after].every((e) => Number.isFinite(e.ms) && Number.isFinite(e.tokens)))
    return 'unmeasured'
  // Count failed attempts too. A zero-pass baseline has no comparable unit cost.
  if (after.tokens * before.passed > before.tokens * best) return 'more-tokens'
  if (after.ms * before.passed > before.ms * best) return 'slower'
  if (remaining) return
  if (
    before.passed &&
    after.tokens * before.passed === before.tokens * best &&
    after.ms * before.passed === before.ms * best
  )
    return 'no-gain'
  return undefined
}

export function decision(before: Evaluation, after: Evaluation, stage: 'train' | 'held-out') {
  if (
    before.runs.length !== after.runs.length ||
    before.runs.some((row, i) => row.length !== after.runs[i]!.length)
  )
    throw Error('Unmatched RSI attempts')
  return assess(before, after, stage)
}

// An incomplete training run can only be rejected or allowed to keep running.
function assess(before: Evaluation, after: Evaluation, stage: 'train' | 'held-out') {
  const remaining = before.attempts - after.attempts
  const active = (r: RsiSample) => r.rules && Object.keys(r.rules).length
  if (!remaining && !after.runs.flat().some(active)) return 'inactive'
  if (!consistentEvidence([...before.runs, ...after.runs].flat())) return 'unmeasured'
  let gains = 0
  for (const [i, row] of after.runs.entries()) {
    const prior = before.runs[i]!
    if ([...prior, ...row].some((r) => !!r.creation !== !!prior[0]?.creation)) return 'unmeasured'
    if (row.some((r) => r.taskHash !== prior[0]?.taskHash)) throw Error('Unmatched RSI tasks')
    const left = prior.length - row.length
    if (after.scores[i]! + left < before.scores[i]!) return 'regression'
    const a = objectives(prior)
    const b = objectives(row)
    if (a.repeats === null || b.repeats === null) return 'unmeasured'
    if (a.code !== null && b.code !== null && b.code + left < a.code) return 'code-regression'
    if (b.first + left < a.first) return 'first-edit-regression'
    if (b.clean + left < a.clean) return 'proposal-regression'
    if (b.truncations > a.truncations) return 'more-truncations'
    if ((b.rereads ?? 0) > (a.rereads ?? 0)) return 'more-rereads'
    if (b.repeats > a.repeats) return 'more-repeated-probes'
    if (
      (b.checked ?? 0) + left < (a.checked ?? 0) ||
      (!left && (b.confirmed ?? 0) < (a.confirmed ?? 0))
    )
      return 'less-evidence'
    const saved = (a.standalone ?? 0) - (b.standalone ?? 0)
    if (saved < 0) return 'more-standalone-probes'
    if (left) {
      if (prior.some(canImprove)) gains++
      continue
    }
    // Require the rule and the gain on the same repeat. Moving a probe into
    // another batch only counts with fresh evidence on the delivered code.
    const improved = row.some((current, j) => {
      const old = prior[j]!
      if (!active(current) || current.status !== 'passed' || !canImprove(old)) return false
      if (old.standalone && !current.standalone && !current.confirmed) return false
      const fewerRequests = current.requests < old.requests && b.requests < a.requests
      if (after.scores[i]! > before.scores[i]! && old.status !== 'passed') return true
      if (current.earlyRule === true && current.firstEdit === 'passed') {
        if (b.first > a.first && old.firstEdit !== 'passed') return true
        if (b.clean > a.clean && !cleanEdit(old) && cleanEdit(current)) return true
        // A quick draft only earns credit if it also ships sooner using fewer tokens.
        if (
          cleanEdit(current) &&
          current.creation &&
          old.creation &&
          ((b.truncations < a.truncations &&
            current.creation.truncations < old.creation.truncations) ||
            (b.writeMs < a.writeMs &&
              old.creation.firstWriteMs !== null &&
              current.creation.firstWriteMs! < old.creation.firstWriteMs &&
              current.ms < old.ms &&
              current.input + current.output < old.input + old.output))
        )
          return true
        if (
          cleanEdit(current) &&
          current.firstEditRequest &&
          old.firstEditRequest &&
          current.firstEditRequest < old.firstEditRequest &&
          fewerRequests
        )
          return true
      }
      // A read of a just-saved version may be necessary. Reward only a saved turn
      // on correct work, never reject a strategy for inspecting its own changes.
      if (
        fewerRequests &&
        cleanEdit(current) &&
        b.savedReads! < a.savedReads! &&
        current.savedReads! < old.savedReads!
      )
        return true
      if (b.rereads! < a.rereads! && current.rereads! < old.rereads!) return true
      if (b.repeats! < a.repeats! && current.repeatedProbes! < old.repeatedProbes!) return true
      return saved > 0 && fewerRequests && canFold(old) && !current.standalone
    })
    if (improved) gains++
  }
  if (!gains) return 'no-target-gain'
  if (stage === 'train' && gains < 2) return 'too-narrow'
  if (remaining) return costIssue(before, after, remaining)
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
  measure(
    policy: RsiRevision,
    generation: number,
    stop?: (runs: RsiSample[][]) => boolean,
  ): Promise<RsiSample[][]>
  propose(policy: RsiRevision, training: Evaluation, feedback: object[]): Promise<unknown>
  /** Independently remeasure the original and frozen challenger, in that order. */
  holdout?(initial: RsiRevision, candidate: RsiRevision): Promise<[RsiSample[][], RsiSample[][]]>
  log?(entry: object): void
}
const digest = (revision: unknown) => hash('sha256', JSON.stringify(revision))

/** The proposer sees only training records. The optional selection stage runs once after freezing. */
export function rsiTrainer({
  initial,
  generations,
  measure,
  propose,
  holdout,
  log = () => {},
}: Training): Plugin {
  if (!Number.isInteger(generations) || generations < 1 || generations > 5)
    throw Error('Use 1..5 generations')
  function score(runs: RsiSample[][], partial = false) {
    if (
      runs.length < 2 ||
      !consistentEvidence(runs.flat()) ||
      runs.some(
        (row) =>
          (!partial && !row.length) ||
          row.some((s) => s.taskHash !== row[0]?.taskHash || !!s.creation !== !!row[0]?.creation) ||
          row.some(
            (s) =>
              s.unmetered !== 0 ||
              s.firstEdit === undefined ||
              (holdout &&
                (!s.taskHash ||
                  !s.finalCode ||
                  s.earlyRule === undefined ||
                  s.confirmed === undefined ||
                  s.rereads === undefined)) ||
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
    const incumbent = rsiRevision.parse(initial)
    let policy = incumbent
    let training = score(await measure(structuredClone(policy), 0))
    const ids = new Set(training.runs.map((row) => row[0]!.taskHash))
    if (holdout && ids.size !== training.runs.length) throw Error('Invalid RSI training split')
    const decisions: object[] = []
    const seen = new Set([digest(policy)])
    log({ stage: 'train', generation: 0, policy, training })
    for (let generation = 1; generation <= generations; generation++) {
      const improvable = training.runs.filter((row) => row.some(canImprove))
      if (improvable.length < 2) {
        log({
          stage: 'stop',
          improvable: improvable.length,
          reason: 'fewer than two tasks with measurable room for improvement',
        })
        break
      }
      const proposed = await propose(
        structuredClone(policy),
        structuredClone({
          ...training,
          runs: training.runs.map((row) => row.map(({ taskHash: _, ...sample }) => sample)),
        }),
        structuredClone(decisions),
      )
      const parsed = proposalRevision.safeParse(proposed).data
      // Tool availability is a host decision. A task where creation is forbidden
      // cannot tell us whether hiding write is safe in a general workspace.
      let candidate = parsed && digest(parsed.omit) === digest(policy.omit) ? parsed : undefined
      // Creation-only evidence cannot justify replacing the refactoring policy.
      if (candidate && training.runs.every((row) => row[0]?.creation)) {
        const creationRules = candidate.program.filter((rule) => rule.generate)
        const retained = policy.program.filter((rule) => !rule.generate)
        candidate = creationRules.length
          ? rsiRevision.safeParse({
              ...policy,
              program: [...creationRules, ...retained],
            }).data
          : undefined
      }
      let stopped: string | undefined
      let next: Evaluation | undefined
      let partialAttempts: number | undefined
      if (candidate && !seen.has(digest(candidate))) {
        seen.add(digest(candidate))
        const runs = await measure(structuredClone(candidate), generation, (rows) => {
          if (
            rows.length !== training.runs.length ||
            rows.some((row, i) => row.length > training.runs[i]!.length)
          )
            throw Error('Unmatched RSI attempts')
          const progress = score(rows, true)
          if (progress.attempts < training.attempts) stopped ??= assess(training, progress, 'train')
          return !!stopped
        })
        if (stopped) partialAttempts = runs.flat().length
        next = score(runs, !!stopped)
      }
      const verdict =
        stopped ?? (next ? decision(training, next, 'train') : candidate ? 'duplicate' : 'invalid')
      const entry = { generation, parent: digest(policy), candidate, verdict, partialAttempts }
      log({ stage: 'train', ...entry, training: next })
      decisions.push({
        generation,
        verdict,
        partialAttempts,
        // Describe rejected actions without putting a complete rejected answer back in context.
        actions: candidate?.program.map((r) => [r.when, r.prefer, !!r.deferProbe, r.generate]),
        scores: next?.scores,
        first: next?.first,
        clean: next?.clean,
        rereads: next?.rereads,
        savedReads: next?.savedReads,
        truncations: next?.truncations,
        repeats: next?.repeats,
        code: next?.code,
        confirmed: next?.confirmed,
        checked: next?.checked,
        standalone: next?.standalone,
        tokens: next?.tokens,
        ms: next?.ms,
      })
      if (candidate && next && verdict === 'accept') {
        policy = candidate
        training = next
      }
    }

    if (!holdout || policy === incumbent) return policy
    const [prior, frozen] = await holdout(structuredClone(incumbent), structuredClone(policy))
    const before = score(prior)
    const after = score(frozen)
    for (const row of prior) {
      const id = row[0]!.taskHash
      if (!id || ids.has(id)) throw Error('Overlapping RSI holdout')
      ids.add(id)
    }
    const verdict = decision(before, after, 'held-out')
    const selected = verdict === 'review' ? policy : incumbent
    log({
      stage: 'selection',
      verdict,
      incumbent: digest(incumbent),
      candidate: digest(policy),
      selected: digest(selected),
      before,
      after,
    })
    return selected
  })
}
