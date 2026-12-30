import { hash, randomUUID } from 'node:crypto'
import { access, writeFile } from 'node:fs/promises'
import { parseArgs } from 'node:util'
import { boot, rsiTrainer, rsiRevision, type RsiRevision } from '../src/index.ts'
import { effort, wireProvider } from '../src/plugins/model/thinking.ts'
import { requestLimit, type Target } from './compare/broker.ts'
import type { Task } from './eval/cases.ts'
import { limit, limitedFetch } from './eval/runner.ts'
import { summarize } from './paired.ts'
import { propose } from './rsi/propose.ts'
import { decision, evaluate } from '../src/plugins/rsi/training.ts'
import { attempt, type Sample } from './rsi/scoring.ts'
import { holdout, refactor, train as types } from './rsi/split.ts'

const { values } = parseArgs({
  options: {
    live: { type: 'boolean' },
    local: { type: 'string' },
    full: { type: 'boolean' },
    refactor: { type: 'boolean' },
    out: { type: 'string' },
    generations: { type: 'string', default: '2' },
    requests: { type: 'string' },
    serial: { type: 'boolean' },
    'proposal-thinking': { type: 'string' },
  },
})
const generations = Number(values.generations)
if (!Number.isInteger(generations) || generations < 1 || generations > 5)
  throw Error('Use --generations 1..5')
if (values.local !== undefined && (!values.local || values.live))
  throw Error('Choose --local MODEL or --live')
const repeats = 3
const train = values.refactor ? refactor : types
const test = values.full ? holdout : holdout.slice(0, 6)
const rounds = values.full ? 3 : 1
const jobs = values.local || values.serial ? 1 : 3
const requestsPerAttempt = requestLimit.parse(Number(values.requests ?? limit))
const initial = rsiRevision.parse({ focus: true, progress: false, prompt: '' })
const attempts = repeats * (generations + 1) * train.length + 3 * rounds * test.length
const cap = attempts * requestsPerAttempt + generations
const digest = (data: unknown) => hash('sha256', JSON.stringify(data))
const log = (entry: object) => console.log(JSON.stringify(entry))
const plan = {
  split: digest([train, test]),
  training: values.refactor ? 'refactor' : 'types',
  train: train.length,
  test: test.length,
  repeats,
  rounds,
  jobs,
  generations,
  requestsPerAttempt,
  proposalThinking: values['proposal-thinking'] ?? 'inherit',
  maxAttempts: attempts,
  maxRequests: cap,
}
log({ stage: 'plan', live: !!values.live, local: values.local, ...plan })

async function run(target: Target, budget: ReturnType<typeof limitedFetch>) {
  const proposalThinking = values['proposal-thinking'] ?? target.thinking ?? 'default'
  effort(wireProvider(new URL(target.url), false), target.model, proposalThinking)
  const proposer = { ...target, thinking: proposalThinking }
  const paired: object[] = []
  const metadata = {
    runId: randomUUID(),
    plannedTasks: test.length,
    plannedRounds: rounds,
    jobs,
    model: target.model,
    thinking: target.thinking ?? 'default',
    proposalThinking,
    maxRequests: requestsPerAttempt,
    endpointHash: digest(target.url),
  }
  log({ stage: 'model', ...metadata })
  // Independent workspaces. Rotate complete groups, never run opponents concurrently on the same task.
  async function score(
    tasks: Task[],
    count: number,
    generation: number | 'frozen',
    policies: (RsiRevision | undefined)[],
    stop?: (runs: Sample[][]) => boolean,
  ) {
    const runs = policies.map(() => tasks.map((): Sample[] => []))
    const queue = tasks.entries()
    let stopped = false
    async function lane() {
      try {
        for (const [i, task] of queue) {
          for (let n = 0; n < count; n++) {
            for (let k = 0; k < policies.length; k++) {
              if (stopped) return
              const j = (k + i + n) % policies.length
              const policy = policies[j]
              const { row, sample } = await attempt(task, policy, target, budget.fetch)
              const arm = policy ? digest(policy) : 'pi'
              const record = { ...metadata, round: n + 1, taskHash: digest(task), ...row }
              log({ stage: 'usage', generation, arm, ...record })
              if (
                row.unmetered ||
                row.usageByRequest?.length !== row.requests ||
                row.incomplete === 'model' ||
                row.incomplete === 'client' ||
                row.incomplete === 'timeout' ||
                row.incomplete === 'insufficient_system_resource'
              )
                throw Error('Incomplete infrastructure or usage data. No selection.')
              runs[j]![i]!.push(sample)
              if (stop?.(runs[j]!)) stopped = true
              if (generation === 'frozen' && j >= policies.length - 2) {
                // Keep Pi disk observations separate from SDK-only metadata in paired reports.
                paired.push(
                  policy
                    ? record
                    : { ...record, firstEdit: undefined, firstEditRequest: undefined },
                )
              }
            }
          }
        }
      } catch (error) {
        stopped = true
        throw error
      }
    }
    const lanes = await Promise.allSettled(Array.from({ length: jobs }, lane))
    for (const lane of lanes) if (lane.status === 'rejected') throw lane.reason
    return runs
  }
  const trainer = await boot([
    rsiTrainer({
      initial,
      generations,
      log,
      measure: async (policy, generation, stop) =>
        (await score(train, repeats, generation, [policy], stop))[0]!,
      propose: (policy, training, feedback) =>
        propose(proposer, budget.fetch, policy, training, feedback, log),
    }),
  ])
  const policy = await trainer.trainRsi().finally(() => trainer.fiber.dispose())

  // Irreversible phase boundary. Neither Pi nor a held-out score is ever sent to propose().
  const frozen = digest(policy)
  const changed = frozen !== digest(initial)
  log({ stage: 'frozen', policy, frozen, changed, requests: budget.count })
  if (!changed) {
    log({
      stage: 'held-out',
      verdict: 'unchanged',
      skipped: true,
      beatsPi: false,
      requests: budget.count,
    })
    return
  }
  const held = (await score(test, rounds, 'frozen', [initial, policy, undefined])).map(evaluate)
  if (digest(policy) !== frozen) throw Error('Frozen revision changed')
  const before = held[0]!,
    after = held.at(-2)!,
    pi = held.at(-1)!
  const comparison = summarize(paired)
  const verdict = decision(before, after, 'held-out')
  const beatsPi =
    verdict === 'review' &&
    'developmentGate' in comparison &&
    comparison.developmentGate &&
    comparison.sampleFloorMet &&
    after.first >= pi.first
  log({
    stage: 'held-out',
    frozen,
    verdict,
    before,
    after,
    pi,
    liftPP: (100 * (after.passed - before.passed)) / after.attempts,
    comparison,
    beatsPi,
    requests: budget.count,
  })
  if (values.out && verdict === 'review')
    await writeFile(values.out, JSON.stringify(policy, null, 2) + '\n', { flag: 'wx' })
}

async function endpoint(): Promise<Target> {
  if (values.local) {
    const host = 'http://127.0.0.1:11434'
    const model = values.local
    const response = await fetch(host + '/api/show', {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
      body: JSON.stringify({ model }),
    })
    const info = await response.json()
    if (
      !response.ok ||
      !info.details ||
      info.remote_model ||
      info.remote_host ||
      model.endsWith(':cloud')
    )
      throw Error('Expected an installed local Ollama model')
    return { url: host + '/v1', key: 'offline', model }
  }
  const {
    AICODE_BASE_URL: url,
    AICODE_API_KEY: key,
    AICODE_MODEL: model,
    AICODE_THINKING: thinking,
  } = process.env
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
  return { url, key, model, thinking: thinking || 'default' }
}

if (values.live || values.local) {
  if (!process.env.COMPARE_PI) throw Error('Set COMPARE_PI to the Pi CLI JavaScript entry')
  await access(process.env.COMPARE_PI)
  const target = { ...(await endpoint()), maxRequests: requestsPerAttempt }
  const budget = limitedFetch(cap)
  try {
    await run(target, budget)
  } finally {
    log({ stage: 'dispatches', requests: budget.count })
  }
}
