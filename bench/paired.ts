import { hash, randomUUID } from 'node:crypto'
import { readFile, stat, writeFile } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { parseArgs } from 'node:util'
import { z } from 'zod'
import { version as currentVersion } from '../src/version.ts'
import { requestLimit, requestUsage, type Target } from './compare/broker.ts'
import { corpus, publicTasks } from './compare/corpus.ts'
import { contracts } from './compare/contracts.ts'
import { generics } from './compare/generics.ts'
import { navigation } from './compare/navigation.ts'
import { projects } from './compare/projects.ts'
import { exercises } from './compare/exercises.ts'
import { sdkFor, trial } from './compare/trial.ts'
import { utilities } from './compare/utilities.ts'
import { original, type Task } from './eval/cases.ts'
import { limit } from './eval/runner.ts'

const agents = ['focus', 'pi'] as const
const defaultRounds = 2
type Result = Awaited<ReturnType<typeof trial>>
type Runner = (
  agent: (typeof agents)[number],
  task: Task,
  target: Target,
) => Promise<Omit<Result, 'finalCode'> & { finalCode?: Result['finalCode'] }>

function validateRounds(rounds: number) {
  if (!Number.isInteger(rounds) || rounds < 1 || rounds > 3) throw Error('Use 1..3 rounds')
}

const concurrency = z.int().min(1).max(4)

function validateJobs(jobs: number) {
  if (!concurrency.safeParse(jobs).success) throw Error('Use 1..4 jobs')
}

async function* runRound(
  tasks: readonly Task[],
  target: Target,
  round: number,
  run: Runner,
  jobs: number,
) {
  // Workers claim whole pairs. The FIFO retains completion order even while the consumer is busy.
  const pending = tasks.entries()
  const ready: (Awaited<ReturnType<Runner>> & { taskHash: string })[] = []
  let wake = Promise.withResolvers<void>()
  let active = Math.min(jobs, tasks.length)
  let stopped = false
  let failure: { error: unknown } | undefined
  async function worker() {
    try {
      for (const [index, task] of pending) {
        const taskHash = hash('sha256', JSON.stringify(task))
        for (const agent of (round + index) % 2 ? agents : agents.toReversed()) {
          if (stopped) return
          const result = await run(agent, task, target)
          if (stopped) return
          ready.push({ ...result, taskHash })
          wake.resolve()
        }
      }
    } catch (error) {
      failure ??= { error }
      stopped = true
    } finally {
      active--
      wake.resolve()
    }
  }
  const workers = Array.from({ length: active }, worker)
  try {
    while (active || ready.length) {
      if (ready.length) yield ready.shift()!
      else if (failure) break
      else {
        await wake.promise
        wake = Promise.withResolvers<void>()
      }
    }
    if (failure) throw failure.error
  } finally {
    stopped = true
    await Promise.all(workers)
  }
}

/** Use the existing trial broker and its per-run HTTP budget for both agents. */
export async function* paired(
  tasks: readonly Task[],
  target: Target,
  rounds = defaultRounds,
  run: Runner = trial,
  jobs = 1,
) {
  validateRounds(rounds)
  validateJobs(jobs)
  const names = new Set(tasks.map((task) => task.name))
  if (!tasks.length || names.size !== tasks.length || names.has(''))
    throw Error('Select tasks with unique names')
  const endpoint = URL.parse(target.url)
  if (
    !target.key ||
    !target.model ||
    endpoint?.protocol !== 'https:' ||
    endpoint.username ||
    endpoint.password
  )
    throw Error('Provide an HTTPS model endpoint, model ID and key')
  const endpointHash = hash('sha256', endpoint.href.replace(/\/$/, ''))
  const plan = {
    runId: randomUUID(),
    plannedTasks: tasks.length,
    plannedRounds: rounds,
    jobs,
    thinking: target.thinking ?? 'default',
    maxRequests: requestLimit.parse(target.maxRequests),
  }
  for (let round = 1; round <= rounds; round++) {
    for await (const row of runRound(tasks, target, round, run, jobs))
      yield { ...plan, round, model: target.model, endpointHash, ...row }
  }
}

async function readAttempts(file: string) {
  const bytes = await readFile(file)
  // Windows PowerShell 5.1 may redirect stdout to UTF-16LE with a BOM.
  const encoding = bytes[0] === 255 && bytes[1] === 254 ? 'utf16le' : 'utf8'
  const rows: unknown[] = []
  for (const [i, line] of bytes.toString(encoding).split('\n').entries()) {
    if (!line.trim()) continue
    try {
      rows.push(JSON.parse(line.trim()))
    } catch {
      throw Error('Invalid JSONL at ' + file + ' line ' + (i + 1))
    }
  }
  if (!rows.length) throw Error('Empty JSONL file ' + file)
  return rows
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      list: { type: 'boolean' },
      run: { type: 'boolean' },
      baseline: { type: 'boolean' },
      'no-focus': { type: 'boolean' },
      report: { type: 'boolean' },
      html: { type: 'string' },
      extended: { type: 'boolean' },
      full: { type: 'boolean' },
      projects: { type: 'boolean' },
      navigation: { type: 'boolean' },
      generics: { type: 'boolean' },
      repeat: { type: 'string' },
      jobs: { type: 'string' },
      requests: { type: 'string' },
      task: { type: 'string', multiple: true },
    },
  })
  if (values.report) {
    if (
      !positionals.length ||
      Object.keys(values).some((key) => key !== 'report' && key !== 'html')
    )
      throw Error('Use --report FILE.jsonl [FILE.jsonl ...] [--html NEW_FILE]')
    const rows: unknown[] = []
    for (const file of positionals) rows.push(...(await readAttempts(file)))
    const { summary, pairs } = analyze(rows)
    if (values.html !== undefined) {
      const template = await readFile(new URL('./compare/dashboard.html', import.meta.url), 'utf8')
      // Keep all user-controlled fields inside an inert JSON data block.
      const data = JSON.stringify({ summary, pairs }).replaceAll('<', '\\u003c')
      await writeFile(
        values.html,
        template.replace('<!--PAIRS-->', () => data),
        { flag: 'wx' },
      )
    }
    console.log(JSON.stringify(summary))
    return
  }
  if (
    positionals.length ||
    values.html !== undefined ||
    !!values.list === !!values.run ||
    (values.baseline && values['no-focus']) ||
    [values.full, values.extended, values.projects, values.navigation, values.generics].filter(
      Boolean,
    ).length > 1
  )
    throw Error(
      'Use --report FILE... or select --list or explicitly --run [--baseline|--no-focus] [--extended|--full|--projects|--navigation|--generics] [--repeat 1..3] [--jobs 1..4] [--requests 1..12] [--task NAME]',
    )

  const rounds = Number(values.repeat ?? defaultRounds)
  validateRounds(rounds)
  const jobs = Number(values.jobs ?? 1)
  validateJobs(jobs)
  const perAttempt = requestLimit.parse(Number(values.requests ?? limit))
  const extra = values.full
    ? [...exercises, ...contracts, ...utilities]
    : values.extended
      ? exercises
      : []
  const suite = values.generics
    ? generics
    : values.navigation
      ? navigation
      : values.projects
        ? projects
        : undefined
  const available = suite
    ? suite.map((t) => t.name)
    : [...original.map((t) => t.name), ...publicTasks, ...extra.map((t) => t.name)]
  const names = available.filter((name) => !values.task || values.task.includes(name))
  if (values.task && names.length !== values.task.length) throw Error('Unknown or duplicate task')
  const subject = values['no-focus'] ? 'aicode' : 'focus'
  const opponent = values.baseline ? 'baseline-focus' : 'pi'
  if (values.list) {
    const maxRequests = names.length * rounds * agents.length * perAttempt
    const pair = [subject, opponent]
    console.log(JSON.stringify({ agents: pair, tasks: names, rounds, jobs, maxRequests }))
    return
  }

  const {
    AICODE_BASE_URL: url,
    AICODE_MODEL: model,
    AICODE_API_KEY: key,
    COMPARE_PI: pi,
    COMPARE_FEST: fest,
  } = process.env
  if (!url || !model || !key) throw Error('Set AICODE_BASE_URL, AICODE_MODEL and AICODE_API_KEY')
  let versions: { currentVersion: string; baselineVersion: string } | undefined
  const run: Runner = (side, task, target) =>
    trial(side === 'focus' ? subject : opponent, task, target, undefined, undefined, {
      observePiFirstEdit: true,
    })
  if (values.baseline) {
    if (!process.env.COMPARE_BASE || !process.env.COMPARE_BASE_VERSION)
      throw Error('Set COMPARE_BASE and COMPARE_BASE_VERSION for --baseline')
    // Preflight the archived SDK before dispatching a single current-version trial.
    const { version: baselineVersion } = await sdkFor('baseline-focus')
    if (baselineVersion === currentVersion) throw Error('Select two different SDK versions')
    versions = { currentVersion, baselineVersion }
  } else if (!pi || !isAbsolute(pi) || !(await stat(pi).catch(() => null))?.isFile())
    throw Error('Set COMPARE_PI to the absolute Pi CLI JavaScript path')
  const needsFest = publicTasks.some((name) => names.includes(name))
  if (needsFest && !fest) throw Error('Set COMPARE_FEST to type-fest@0.21.3')
  const base = suite ?? (needsFest ? await corpus(fest!) : original)
  const selected = [...base, ...extra].filter((t) => names.includes(t.name))
  const rows = []
  const thinking = process.env.AICODE_THINKING || 'default'
  const target = { url, model, key, thinking, maxRequests: perAttempt }
  for await (const result of paired(selected, target, rounds, run, jobs)) {
    const row = { ...result, ...versions }
    rows.push(row)
    console.log(JSON.stringify(row))
  }
  const report = summarize(rows)
  console.error(JSON.stringify(report))
  if ('developmentGate' in report && !report.developmentGate) process.exitCode = 1
}

const count = z.int().nonnegative()
const verdict = z.enum(['passed', 'assertions', 'files']).nullish()
const digest = z.string().regex(/^[0-9a-f]{64}$/)
const sdkVersion = z.string().regex(/^\d+\.\d+\.\d+(?:-rc\.\d+)?$/)
const attempt = z.object({
  runId: z.uuid().optional(),
  plannedTasks: z.int().positive().optional(),
  plannedRounds: z.int().min(1).max(3).optional(),
  jobs: concurrency.optional(),
  round: z.int().positive(),
  model: z.string().min(1).optional(),
  thinking: z.string().min(1).default('default'),
  endpointHash: digest.optional(),
  taskHash: digest.optional(),
  agent: z.enum([...agents, 'aicode', 'baseline-focus']),
  currentVersion: sdkVersion.optional(),
  baselineVersion: sdkVersion.optional(),
  firstMutationOk: z.boolean().nullish(),
  firstEdit: verdict,
  finalCode: verdict,
  firstEditRequest: z.int().min(1).max(limit).nullish(),
  focusedFiles: count.max(4).optional(),
  focusReadsBeforeWrite: count.optional(),
  readsOfSavedVersion: count.optional(),
  repoMapSent: z.boolean().optional(),
  changed: count.optional(),
  task: z.string().min(1),
  status: z.enum(['passed', 'files', 'agent', 'assertions']),
  diagnostics: z
    .array(
      z.object({
        location: z.enum(['agent', 'workspace', 'checks', 'protected', 'source', 'compiler']),
        code: z.int().positive().optional(),
        count: z.int().positive(),
      }),
    )
    .max(13)
    .optional(),
  requests: z.int().min(1).max(limit),
  maxRequests: requestLimit,
  denied: count,
  input: count,
  output: count,
  unmetered: count,
  usageByRequest: z.array(requestUsage.nullable()).max(limit).optional(),
  answered: z.boolean(),
  inlineDelivery: z.literal(true).optional(),
  // Only known stop codes belong in the offline report, never provider text.
  incomplete: z
    .enum(['timeout', 'empty', 'length', 'steps', 'tokens', 'loop', 'verification'])
    .nullish()
    .catch(undefined),
  ms: count,
  setupMs: count.optional(),
})

type Attempt = z.infer<typeof attempt>

function totals(rows: Attempt[]) {
  const passed = rows.filter((row) => row.status === 'passed').length
  function sum(key: 'requests' | 'denied' | 'input' | 'output' | 'unmetered' | 'ms') {
    return rows.reduce((total, row) => total + row[key], 0)
  }
  const input = sum('input')
  const output = sum('output')
  const tokens = input + output
  const unmetered = sum('unmetered')
  // Pi and historical SDK logs have no attachment receipts. Omit aggregates
  // for any group with missing data, instead of counting those rows as zero.
  const attachments =
    rows.length && rows.every((row) => row.focusedFiles !== undefined)
      ? {
          focusedFiles: rows.reduce((total, row) => total + row.focusedFiles!, 0),
          focusReadsBeforeWrite: rows.reduce((total, row) => total + row.focusReadsBeforeWrite!, 0),
          attemptsWithFocusReads: rows.filter((row) => row.focusReadsBeforeWrite).length,
        }
      : undefined
  // Mixed suites also contain named-file tasks where no map was requested.
  const mapRows = rows.filter((row) => row.repoMapSent !== undefined)
  // A write carrying its own answer counts in full toward totals, never as a
  // separate closing request. Incomplete attempts still suppress the breakdown.
  const inline = rows.filter((r) => r.answered && r.inlineDelivery).length
  const replies = rows.flatMap(
    (r) => (r.answered && !r.inlineDelivery && r.usageByRequest?.at(-1)) || [],
  )
  const first = rows.flatMap((r) => {
    const u = r.usageByRequest?.[0]
    return r.setupMs !== undefined && u?.firstDeltaMs !== undefined
      ? [r.setupMs + u.firstDeltaMs]
      : []
  })
  return {
    ...(first.length &&
      first.length === rows.length && {
        firstActivityMs: first.reduce((sum, ms) => sum + ms, 0),
      }),
    ...attachments,
    ...(rows.length > 0 &&
      rows.every((r) => r.readsOfSavedVersion !== undefined) && {
        readsOfSavedVersion: rows.reduce((n, r) => n + r.readsOfSavedVersion!, 0),
      }),
    ...(rows.length > 0 &&
      replies.length + inline === rows.length && {
        finalReplies: {
          ...(inline && { inline }),
          input: replies.reduce((n, r) => n + r.input, 0),
          output: replies.reduce((n, r) => n + r.output, 0),
          ...(replies.every((r) => r.ms !== undefined) && {
            ms: replies.reduce((n, r) => n + r.ms!, 0),
          }),
        },
      }),
    ...(mapRows.length > 0 && {
      mapEligibleAttempts: mapRows.length,
      attemptsWithRepoMap: mapRows.filter((row) => row.repoMapSent).length,
    }),
    passed,
    codePassed: rows.filter((row) => row.finalCode === 'passed').length,
    codeUngraded: rows.filter((row) => row.finalCode === null).length,
    input,
    output,
    tokens,
    unmetered,
    requests: sum('requests'),
    denied: sum('denied'),
    ms: sum('ms'),
    tokensPerSuccess: passed && !unmetered ? tokens / passed : null,
  }
}

function editTotals(rows: Attempt[]) {
  const edits = rows.filter((row) => row.firstEdit === 'passed')
  // The SDK can abort after committing to disk but before tools/complete.
  const ungraded = rows.filter((row) => row.firstEdit === null)
  const interrupted = ungraded.filter((row) => row.changed || row.status === 'files').length
  return {
    firstEditPassed: edits.length,
    noEdit: ungraded.length - interrupted,
    interrupted,
    repaired: rows.filter(
      (row) => row.firstEdit && row.firstEdit !== 'passed' && row.status === 'passed',
    ).length,
    lostAfterPass: edits.filter((row) => row.status !== 'passed').length,
  }
}

/** Compare like-for-like attempts, including the costs of failed edits. */
export function summarize(records: readonly unknown[]) {
  return analyze(records).summary
}

function analyze(records: readonly unknown[]) {
  const rows = records.map((record) => attempt.parse(record))
  const seen = new Set<string>()
  // Historical trial() logs may omit all three fields. Never merge these with fingerprinted runs.
  const environmentMatched = !!rows[0]?.model
  const runId = rows[0]?.runId ?? null
  const current = rows[0]?.currentVersion
  const baseline = rows[0]?.baselineVersion
  if (!!current !== !!baseline || (baseline && (!runId || current === baseline)))
    throw Error('Expected a planned comparison of two distinct SDK versions')
  const opponent = baseline ? 'baseline-focus' : 'pi'
  const subject = !baseline && rows.some((r) => r.agent === 'aicode') ? 'aicode' : 'focus'
  // Older focused comparisons only observed SDK edits. Require complete
  // paired snapshots whenever either Pi snapshot field is present.
  const edits =
    !!baseline ||
    subject === 'aicode' ||
    rows.some(
      (r) => r.agent === 'pi' && (r.firstEdit !== undefined || r.firstEditRequest !== undefined),
    )
  const hashes = new Map<string, string>()
  for (const row of rows) {
    // Legacy incomplete attempts have no final code grade. The first edit
    // alone says nothing about what survived later tool calls.
    if (row.finalCode === undefined)
      row.finalCode = row.status === 'agent' || row.incomplete === 'timeout' ? null : row.status
    if (
      (row.incomplete === 'timeout' && (row.finalCode !== null || row.status === 'passed')) ||
      (row.incomplete !== 'timeout' && row.status !== 'agent' && row.finalCode !== row.status)
    )
      throw Error('Inconsistent final code verdict')
    if (row.maxRequests !== rows[0]?.maxRequests || row.requests > row.maxRequests)
      throw Error('Inconsistent request limit')
    if (
      row.currentVersion !== current ||
      row.baselineVersion !== baseline ||
      (row.agent !== subject && row.agent !== opponent)
    )
      throw Error('Inconsistent comparison agents or SDK versions')
    if (row.agent === 'pi' && row.repoMapSent !== undefined)
      throw Error('Unexpected repository map metric for Pi')
    if (row.agent === 'aicode' && (row.focusedFiles !== 0 || row.repoMapSent))
      throw Error('Expected an unfocused run without attachments')
    if (row.focusedFiles !== undefined || row.focusReadsBeforeWrite !== undefined) {
      if (
        row.agent === 'pi' ||
        row.focusedFiles === undefined ||
        row.focusReadsBeforeWrite === undefined ||
        (!row.focusedFiles && row.focusReadsBeforeWrite)
      )
        throw Error('Inconsistent attachment metrics')
    }
    if (row.usageByRequest) {
      const usage = row.usageByRequest
      if (
        usage.length !== row.requests ||
        usage.filter((u) => !u).length !== row.unmetered ||
        usage.reduce((n, u) => n + (u?.input ?? 0), 0) !== row.input ||
        usage.reduce((n, u) => n + (u?.output ?? 0), 0) !== row.output
      )
        throw Error('Inconsistent per-request usage')
    }
    if (
      edits ||
      row.firstMutationOk !== undefined ||
      row.firstEdit !== undefined ||
      row.firstEditRequest !== undefined
    ) {
      if (
        (row.agent === 'pi' && row.firstMutationOk !== undefined) ||
        row.firstEdit === undefined ||
        row.firstEditRequest === undefined ||
        (row.firstEdit === null) !== (row.firstEditRequest === null) ||
        (row.firstEdit === null &&
          (row.status === 'passed' || (row.changed && row.status === 'assertions'))) ||
        (row.firstEditRequest !== null && row.firstEditRequest > row.requests)
      )
        throw Error('Inconsistent first edit metadata')
    }
    if (
      row.model !== rows[0]?.model ||
      row.thinking !== rows[0]?.thinking ||
      row.endpointHash !== rows[0]?.endpointHash ||
      !!row.endpointHash !== environmentMatched ||
      !!row.taskHash !== environmentMatched
    )
      throw Error('Inconsistent model, thinking level or endpoint metadata')
    if (row.taskHash) {
      const first = hashes.get(row.task)
      if (first && first !== row.taskHash) throw Error('Inconsistent task revision')
      hashes.set(row.task, row.taskHash)
    }
    const id = [row.round, row.agent, row.task].join(':')
    if (seen.has(id)) throw Error('Duplicate trial')
    seen.add(id)
    if (
      row.inlineDelivery &&
      (!row.answered || row.denied || !row.firstMutationOk || row.firstEditRequest !== row.requests)
    )
      throw Error('Inconsistent inline delivery')
    if (row.unmetered > row.requests || (row.status === 'passed' && (!row.answered || row.denied)))
      throw Error('Inconsistent trial outcome')
  }
  const tasks = new Set(rows.map((row) => row.task)).size
  const rounds = rows.reduce((max, row) => Math.max(max, row.round), 0)
  const pairs = tasks * rounds
  if (!pairs || rows.length !== pairs * agents.length) throw Error('Incomplete task/round pairs')
  // A prefix ending on a complete pair can otherwise look like a smaller experiment.
  for (const row of rows) {
    if ((row.runId ?? null) !== runId) throw Error('Mixed run IDs')
    if (row.jobs !== rows[0]?.jobs) throw Error('Mixed jobs in a single run')
    if (runId) {
      if (!environmentMatched || row.plannedTasks !== tasks || row.plannedRounds !== rounds)
        throw Error('Incomplete or inconsistent run plan')
    } else if (row.plannedTasks !== undefined || row.plannedRounds !== undefined) {
      throw Error('Missing run ID for planned trials')
    }
  }
  // Keep the legacy "focus" summary key for readers. Raw agent IDs distinguish the two modes.
  const focusRows = rows.filter((r) => r.agent === subject)
  const opponentRows = rows.filter((r) => r.agent === opponent)
  const plan = {
    tasks,
    rounds,
    jobs: rows[0]?.jobs ?? 1,
    requestsPerAttempt: rows[0]!.maxRequests,
    subject,
    thinking: rows[0]!.thinking,
    pairs,
    environmentMatched,
    runId,
    planMatched: runId !== null,
  }
  const pairKey = (row: Attempt) => row.round + ':' + row.task
  const compare = new Map(opponentRows.map((r) => [pairKey(r), r]))
  const aligned = focusRows.map((r) => ({ current: r, baseline: compare.get(pairKey(r))! }))
  const same = aligned.filter(
    (p) => p.current.status === 'passed' && p.baseline.status === 'passed',
  )
  const focus = { ...totals(focusRows), ...(edits && editTotals(focusRows)) }
  const other = { ...totals(opponentRows), ...(edits && editTotals(opponentRows)) }
  const both = same.length
  const neither = pairs - focus.passed - other.passed + both
  const shared = {
    current: totals(same.map((p) => p.current)),
    baseline: totals(same.map((p) => p.baseline)),
  }
  if (current && baseline) {
    return {
      pairs: aligned,
      summary: {
        ...plan,
        comparison: 'aicode-versions',
        outcomes: {
          both,
          neither,
          currentOnly: focus.passed - both,
          baselineOnly: other.passed - both,
        },
        shared,
        current: { ...focus, agent: subject, version: current },
        baseline: { ...other, agent: opponent, version: baseline },
      },
    }
  }
  const pi = other
  const outcomes = { both, focusOnly: focus.passed - both, piOnly: pi.passed - both, neither }
  const codeGainPp =
    focus.codeUngraded || pi.codeUngraded
      ? null
      : (100 * (focus.codePassed - pi.codePassed)) / pairs
  const passGainPp = (100 * (focus.passed - pi.passed)) / pairs
  const timeSavingsPct = pi.ms ? (100 * (pi.ms - focus.ms)) / pi.ms : null
  const tokenSavingsPct =
    !pi.tokensPerSuccess || focus.tokensPerSuccess === null
      ? null
      : (100 * (pi.tokens * focus.passed - focus.tokens * pi.passed)) / (pi.tokens * focus.passed)
  const developmentGate =
    codeGainPp !== null &&
    codeGainPp > 0 &&
    passGainPp >= 10 &&
    tokenSavingsPct !== null &&
    tokenSavingsPct >= 20 &&
    timeSavingsPct !== null &&
    timeSavingsPct >= 15
  const summary = {
    ...plan,
    outcomes,
    shared: { focus: shared.current, pi: shared.baseline },
    focus,
    pi,
    codeGainPp,
    passGainPp,
    tokenSavingsPct,
    timeSavingsPct,
    developmentGate,
    sampleFloorMet: tasks >= 30 && rounds >= 3,
  }
  return { summary, pairs: aligned.map(({ current: focus, baseline: pi }) => ({ focus, pi })) }
}

if (import.meta.main) await main()
