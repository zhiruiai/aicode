import { mkdtempDisposable, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createHarness, type Model, RunMeter } from '../../src/index.ts'
import type { Task } from './cases.ts'
import { grade } from './grade.ts'

export const limit = 12
const tokenLimit = 250000

export function limitedFetch(cap: number, send: typeof fetch = globalThis.fetch) {
  let count = 0
  const request: typeof fetch = async (input, init) => {
    if (count >= cap) throw new Error('HTTP request limit reached')
    count++
    return send(input, init)
  }
  return {
    fetch: request,
    get count() {
      return count
    },
  }
}

function failure(message: string) {
  if (/Stale version/i.test(message)) return 'stale'
  if (/not found/i.test(message)) return 'missing'
  if (/unique/i.test(message)) return 'ambiguous'
  if (/denied/i.test(message)) return 'denied'
  if (/version|whole/i.test(message)) return 'version'
  if (/unchanged/i.test(message)) return 'unchanged'
  if (/invalid|expected|unrecognized|JSON/i.test(message)) return 'arguments'
  return 'error'
}

export async function runCase(
  task: Task,
  model: Model,
  contracts = false,
  budget = tokenLimit,
  testFirst = false,
) {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'aicode-eval-'))
  const root = dir.path
  for (const [name, source] of Object.entries(task.files)) await writeFile(join(root, name), source)
  const examples = 'acceptance.ts'
  if (contracts) await writeFile(join(root, examples), task.examples)
  const ctx = await createHarness({
    root,
    model,
    contracts: contracts ? [examples] : undefined,
    write: true,
    checkCode: true,
    testFirst,
    learn: false,
    steps: limit,
    async approveFile(change) {
      return (
        change.kind === 'edit' &&
        Object.hasOwn(task.files, change.path) &&
        !task.unchanged?.includes(change.path)
      )
    },
  })
  const probes = { requested: 0, rechecked: 0, failed: 0, cached: 0 }
  ctx.on('code/probe', ({ passed, recheck, cached }) => {
    if (cached) probes.cached++
    if (recheck) probes.rechecked++
    else probes.requested++
    if (!passed) probes.failed++
  })
  const typeCases = {
    baseline: 0,
    rechecks: 0,
    revisions: 0,
    latest: null as { passed: number; total: number } | null,
  }
  if (testFirst)
    ctx.on('code/cases', ({ phase, passed, total }) => {
      if (phase === 'baseline') typeCases.baseline++
      else if (phase === 'recheck') typeCases.rechecks++
      else typeCases.revisions++
      typeCases.latest = { passed, total }
    })
  const actions: string[] = []
  const codeOps: string[] = []
  let toolCalls = 0,
    toolErrors = 0
  ctx.on('tools/complete', async (results) => {
    toolCalls += results.length
    toolErrors += results.filter((result) => !result.ok).length
  })
  ctx.on('tool/end', ({ name, arguments: args }, outcome) => {
    actions.push(name + (outcome.ok ? '' : '!' + failure(outcome.content)))
    // Retain validated operation names only, never arguments, previews or source.
    if (name === 'code' && outcome.ok) codeOps.push(JSON.parse(args).op)
  })
  const meter = new RunMeter(budget, limit)
  const start = performance.now()
  let status = 'passed'
  let error: string | undefined
  try {
    const prompt =
      task.prompt + ' Edit only existing files. TypeScript strict mode. No external dependencies.'
    await ctx.agent.run(
      prompt +
        (contracts ? ' See acceptance.ts for read-only examples. Fix all contract errors.' : ''),
      { parentMeter: meter },
    )
  } catch (cause) {
    status = 'agent'
    error = cause instanceof Error ? cause.message.slice(0, 320) : 'Agent failed'
  } finally {
    await ctx.fiber.dispose()
  }
  const ms = Math.round(performance.now() - start)
  const changes: string[] = []
  for (const [path, source] of Object.entries(task.files)) {
    if ((await readFile(join(root, path), 'utf8')) !== source) changes.push(path)
  }
  const diagnostic = await grade(task, root)
  if (status === 'passed' && diagnostic) status = 'assertions'
  return {
    task: task.name,
    contracts,
    testFirst,
    status,
    passed: status === 'passed',
    steps: meter.steps,
    usage: meter.usage,
    estimated: meter.estimated,
    ms,
    toolCalls,
    toolErrors,
    actions,
    codeOps,
    probes,
    typeCases: testFirst ? typeCases : undefined,
    changes: changes.sort(),
    error,
    diagnostic,
  }
}

interface SuiteOptions {
  repeat?: number
  contracts?: boolean
  testFirst?: boolean
  maxRequests?: number
  maxTokens?: number
}

type CaseResult = Awaited<ReturnType<typeof runCase>> & { attempt: number; requests: number }

// Keep classifications stable and exclude model text, paths and diagnostics from aggregates.
function failureKind(result: CaseResult) {
  if (result.passed) return undefined
  if (result.status === 'assertions') return 'assertions'
  const error = result.error ?? ''
  if (error === 'HTTP request limit reached') return 'requests'
  if (error.startsWith('Token budget')) return 'tokens'
  if (error.startsWith('Step limit')) return 'steps'
  if (error.startsWith('Loop stopped')) return 'loop'
  if (
    /^Fix (new )?TypeScript/.test(error) ||
    error.startsWith('Fix type cases before finishing:') ||
    error.startsWith('Before editing TS/JS, call type_cases')
  )
    return 'verification'
  return 'agent'
}

function counts(total: number) {
  const failures: Partial<Record<NonNullable<ReturnType<typeof failureKind>>, number>> = {}
  return {
    total,
    attempted: 0,
    passed: 0,
    failed: 0,
    aborted: 0,
    failures,
    requests: 0,
    usage: { input: 0, output: 0, cached: 0 },
    estimated: false,
    toolCalls: 0,
    toolErrors: 0,
    changedFiles: 0,
    ms: 0,
  }
}

function summarize(group: ReturnType<typeof counts>) {
  const { total, passed, failed, attempted, usage } = group
  return {
    ...group,
    tokens: usage.input + usage.output,
    untested: total - attempted,
    // A partial schedule with no observed failures cannot establish consistency.
    allPassed: failed ? false : passed === total ? true : null,
  }
}

/** Keep each trial isolated while charging retries and failed completions to one budget. */
export async function runSuite(
  tasks: readonly Task[],
  { repeat = 1, contracts = false, testFirst = false, maxRequests, maxTokens }: SuiteOptions,
  create: (transport: typeof fetch) => Model,
  report: (result: CaseResult) => void,
  send: typeof fetch = globalThis.fetch,
) {
  if (!tasks.length || !Number.isInteger(repeat) || repeat < 1 || repeat > 5)
    throw Error('Choose a task or suite and optional --repeat 1..5')
  const total = tasks.length * repeat
  maxRequests ??= total * limit
  maxTokens ??= total * tokenLimit
  if (![maxRequests, maxTokens].every((value) => Number.isSafeInteger(value) && value >= 1))
    throw Error('--max-requests and --max-tokens must be positive integers')
  const transport = limitedFetch(maxRequests, send)
  const suite = counts(total)
  const byTask = new Map<string, ReturnType<typeof counts>>()
  for (const { name } of tasks) {
    const row = byTask.get(name)
    if (row) row.total += repeat
    else byTask.set(name, counts(repeat))
  }
  let stopped: 'requests' | 'tokens' | undefined
  for (let i = 0; i < total; i++) {
    const remaining = maxTokens - suite.usage.input - suite.usage.output
    if (transport.count >= maxRequests) {
      stopped = 'requests'
      break
    }
    if (remaining <= 0) {
      stopped = 'tokens'
      break
    }
    const requestsLeft = maxRequests - transport.count
    const http = limitedFetch(Math.min(limit, requestsLeft), transport.fetch)
    const task = tasks[i % tasks.length]!
    const trial = await runCase(
      task,
      create(http.fetch),
      contracts,
      Math.min(tokenLimit, remaining),
      testFirst,
    )
    const result = { ...trial, attempt: Math.floor(i / tasks.length) + 1, requests: http.count }
    const kind = failureKind(result)
    // If both limits coincide, the trial received its full allowance. Only
    // a smaller remaining suite budget can cut a trial short.
    if (kind === 'requests' && transport.count >= maxRequests) stopped = 'requests'
    if (kind === 'tokens' && remaining <= tokenLimit) stopped = 'tokens'
    const interrupted =
      (stopped === 'requests' && requestsLeft < limit) ||
      (stopped === 'tokens' && remaining < tokenLimit)
    for (const group of [suite, byTask.get(task.name)!]) {
      group.attempted++
      if (interrupted) group.aborted++
      else if (kind) {
        group.failed++
        group.failures[kind] = (group.failures[kind] ?? 0) + 1
      } else group.passed++
      group.requests += result.requests
      group.usage.input += result.usage.input
      group.usage.output += result.usage.output
      group.usage.cached += result.usage.cached
      group.estimated ||= result.estimated
      group.ms += result.ms
      group.toolCalls += result.toolCalls
      group.toolErrors += result.toolErrors
      group.changedFiles += result.changes.length
    }
    report(result)
    if (stopped) break
  }
  return {
    ...summarize(suite),
    contracts,
    testFirst,
    stopped,
    byTask: Array.from(byTask, ([task, row]) => ({ task, ...summarize(row) })),
  }
}
