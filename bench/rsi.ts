import { hash } from 'node:crypto'
import { mkdtempDisposable } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import {
  createHarness,
  modelFromEnv,
  rsiOptions,
  rsiRevision,
  type Plugin,
  type RsiRevision,
} from '../src/index.ts'
import { broker, type Target } from './compare/broker.ts'
import { trial } from './compare/trial.ts'
import { utilities } from './compare/utilities.ts'
import { projects, type Task } from './eval/cases.ts'
import { limit, limitedFetch } from './eval/runner.ts'

// The split and grader are fixed by the runner. The model sees only anonymized train traces.
const train = ['bounded-flatten', 'entry-record', 'required-keys'].map((name) =>
  utilities.find((t) => t.name === name)!,
)
const test = projects
const repeats = 3
const initial: RsiRevision = { focus: true, progress: false, prompt: '' }
const log = (entry: object) => console.log(JSON.stringify(entry))

async function attempt(task: Task, policy: RsiRevision, target: Target, send: typeof fetch) {
  const { focus, plugins } = rsiOptions(policy)
  const steps: string[][] = []
  let isolated = 0
  const trace: Plugin = {
    name: 'trajectory',
    inject: ['tools'],
    apply(ctx) {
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
  const r = await trial(focus ? 'focus' : 'aicode', task, target, send, [...plugins, trace])
  const invalid =
    r.unmetered ||
    r.incomplete === 'model' ||
    r.incomplete === 'timeout' ||
    r.incomplete === 'insufficient_system_resource'
  if (invalid) {
    log({ stage: 'incomplete', requests: r.requests, unmetered: r.unmetered, reason: r.incomplete })
    throw Error('Incomplete infrastructure or usage data. No selection.')
  }
  return {
    status: r.status,
    stop: r.incomplete,
    firstEdit: r.firstEdit,
    changed: r.changed,
    steps,
    isolated,
    probes: (r.probes ?? 0) - (r.rechecks ?? 0),
    requests: r.requests,
    tokens: r.input + r.output,
  }
}

type Sample = Awaited<ReturnType<typeof attempt>>

function evaluate(runs: Sample[][]) {
  const scores = runs.map((samples) => samples.filter((r) => r.status === 'passed').length)
  const passed = scores.reduce((a, b) => a + b)
  const samples = runs.flat()
  const tokens = samples.reduce((n, r) => n + r.tokens, 0)
  return {
    scores,
    passed,
    requests: samples.reduce((n, r) => n + r.requests, 0),
    tokens,
    tokensPerPass: passed ? tokens / passed : null,
    runs,
  }
}

type Evaluation = Awaited<ReturnType<typeof evaluate>>

function decision(before: Evaluation, after: Evaluation) {
  if (after.scores.some((n, i) => before.scores[i] === repeats && n <= repeats / 3))
    return 'regression'
  if (after.passed <= before.passed) return 'no-gain'
  if (after.scores.filter((n, i) => n > before.scores[i]!).length < 2) return 'too-narrow'
  return 'accept'
}

async function propose(
  target: Target,
  send: typeof fetch,
  policy: RsiRevision,
  training: Evaluation,
  decisions: object[],
) {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'aicode-proposal-'))
  const signal = AbortSignal.timeout(120000)
  await using service = await broker(target, signal, send)
  const model = modelFromEnv({
    AICODE_PROVIDER: 'custom',
    AICODE_BASE_URL: service.url,
    AICODE_MODEL: target.model,
    AICODE_API_KEY: service.token,
  })
  const app = await createHarness({
    root: dir.path,
    model,
    ...rsiOptions(policy),
    learn: false,
    steps: 1,
    maxOutput: 1024,
  })
  try {
    const request = [
      'Revise your own coding workflow. Reply with exactly {"focus":true,"progress":false,"prompt":"your advice"} using your chosen booleans and string. No other keys or prose.',
      'focus preloads named files. progress shows edit and in-memory probe counts after repeated probes.',
      'prompt is one line of general advice for both solving and revising, at most 480 characters. No solutions, task identifiers or code.',
      'Increase independently graded successes across tasks, then minimize tokens. Each task has three runs, 12 requests per run. ! marks a tool error. Isolated probes loaded no workspace files.',
      'The next policy must improve at least two tasks, increase total passes and never drop a perfect task below 2/3. Avoid rejected policies.',
      JSON.stringify({ policy, training: training.runs, decisions }),
    ].join('\n')
    const result = await app.agent
      .run(request, { signal, retry: { enabled: false } })
      .catch((err: unknown) => {
        if (service.stats.unmetered || signal.aborted) throw err
        if (
          err instanceof Error &&
          /^(Empty model response|Incomplete model response \((?:length|max_tokens|content_filter)\))$/.test(
            err.message,
          )
        )
          return undefined
        throw err
      })
    if (service.stats.unmetered || service.stats.requests !== 1)
      throw Error('Incomplete proposal usage')
    if (!result) return
    const text = result.answer.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, '$1')
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      return
    }
    return rsiRevision.safeParse(parsed).data
  } finally {
    log({ stage: 'proposal', generation: decisions.length + 1, usage: service.stats })
    await app.fiber.dispose()
  }
}

async function run(target: Target, generations: number, budget: ReturnType<typeof limitedFetch>) {
  // Each task runs in its own lane. Alternate the order of the held-out pair.
  async function score(tasks: Task[], ...policies: RsiRevision[]) {
    const runs = policies.map(() => tasks.map((): Sample[] => []))
    const lanes = await Promise.allSettled(
      tasks.map(async (task, i) => {
        for (let n = 0; n < repeats; n++) {
          const order = Array.from(policies.keys())
          if ((i + n) % 2) order.reverse()
          for (const j of order) {
            const sample = await attempt(task, policies[j]!, target, budget.fetch)
            runs[j]![i]!.push(sample)
            log({ stage: 'usage', requests: sample.requests, tokens: sample.tokens })
          }
        }
      }),
    )
    for (const lane of lanes) if (lane.status === 'rejected') throw lane.reason
    return runs.map(evaluate)
  }
  let policy = initial
  let training = (await score(train, policy))[0]!
  const decisions: object[] = []
  const seen = new Set([JSON.stringify(initial)])
  log({ stage: 'train', generation: 0, policy, training })
  for (let generation = 1; generation <= generations; generation++) {
    if (training.scores.filter((n) => n < repeats).length < 2) {
      log({ stage: 'stop', reason: 'fewer than two improvable tasks' })
      break
    }
    const candidate = await propose(target, budget.fetch, policy, training, decisions)
    const key = JSON.stringify(candidate)
    const next = candidate && !seen.has(key) ? (await score(train, candidate))[0] : undefined
    const verdict = next ? decision(training, next) : candidate ? 'duplicate' : 'invalid'
    const entry = { generation, candidate, verdict }
    log({ stage: 'train', ...entry, training: next })
    decisions.push({ ...entry, scores: next?.scores, tokens: next?.tokens })
    if (next) seen.add(key)
    if (candidate && next && verdict === 'accept') {
      policy = candidate
      training = next
    }
  }
  // No proposal, policy change or training decision after this point.
  log({ stage: 'frozen', policy, requests: budget.count })
  const held = await score(test, ...(policy === initial ? [initial] : [initial, policy]))
  const before = held[0]!
  const after = held[1] ?? before
  const liftPP = (100 * (after.passed - before.passed)) / (test.length * repeats)
  log({
    stage: 'held-out',
    before,
    after: held[1],
    reused: after === before,
    liftPP,
    requests: budget.count,
  })
}

const { values } = parseArgs({
  options: { live: { type: 'boolean' }, generations: { type: 'string', default: '2' } },
})
const generations = Number(values.generations)
if (!Number.isInteger(generations) || generations < 1 || generations > 5)
  throw Error('Use --generations 1..5')
const attempts = repeats * ((generations + 1) * train.length + 2 * test.length)
const cap = attempts * limit + generations
log({
  stage: 'plan',
  live: !!values.live,
  split: hash('sha256', JSON.stringify([train, test])),
  train: train.length,
  test: test.length,
  repeats,
  generations,
  maxAttempts: attempts,
  maxRequests: cap,
})
if (values.live) {
  const { AICODE_BASE_URL: url, AICODE_API_KEY: key, AICODE_MODEL: model } = process.env
  const endpoint = url && URL.canParse(url) ? new URL(url) : undefined
  if (
    !url ||
    !model ||
    !key ||
    !endpoint ||
    endpoint.protocol !== 'https:' ||
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash
  )
    throw Error('Provide an HTTPS endpoint, model ID and key')
  log({ stage: 'model', model })
  const budget = limitedFetch(cap)
  try {
    await run({ url, model, key }, generations, budget)
  } finally {
    log({ stage: 'dispatches', requests: budget.count })
  }
}
