import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempDisposable, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { original } from '../bench/eval/cases.ts'
import { paired, summarize } from '../bench/paired.ts'

const target = { url: 'https://fixture.invalid/v1', key: 'unused', model: 'test' }

async function collect<T>(source: AsyncIterable<T>) {
  const rows: T[] = []
  for await (const row of source) rows.push(row)
  return rows
}

function result(agent: 'pi' | 'focus', task: string, passed = true) {
  return {
    agent,
    task,
    status: passed ? ('passed' as const) : ('assertions' as const),
    ms: 100,
    requests: 2,
    denied: 0,
    unmetered: 0,
    answered: true,
    input: 90,
    output: 10,
    changed: 1,
  }
}

test('pairs use the same task and target, alternating first agent by task and by round', async () => {
  const rows = await collect(
    paired(original.slice(0, 2), target, 2, async (agent, task, endpoint) => {
      assert.equal(endpoint, target)
      assert.ok(original.includes(task))
      return result(agent, task.name)
    }),
  )
  assert.deepEqual(
    rows.map((r) => [r.round, r.task, r.agent]),
    [
      [1, 'tuple-index', 'focus'],
      [1, 'tuple-index', 'pi'],
      [1, 'request-union', 'pi'],
      [1, 'request-union', 'focus'],
      [2, 'tuple-index', 'pi'],
      [2, 'tuple-index', 'focus'],
      [2, 'request-union', 'focus'],
      [2, 'request-union', 'pi'],
    ],
  )
})

test('invalid schedules stop before any model call', async () => {
  const run = async () => assert.fail('unexpected model call')
  for (const jobs of [0, 5, 2.1, NaN])
    await assert.rejects(collect(paired(original, target, 1, run, jobs)), /jobs/)
  await assert.rejects(collect(paired(original, target, 4, run)), /rounds/)
  await assert.rejects(collect(paired([], target, 1, run)), /tasks/)
  await assert.rejects(collect(paired([original[0]!, original[0]!], target, 1, run)), /tasks/)
  await assert.rejects(
    collect(paired(original, { ...target, url: 'http://fixture.invalid' }, 1, run)),
    /HTTPS/,
  )
})

test('jobs refill in completion order, serialize each pair and wait between rounds', async () => {
  const tasks = ['a', 'b', 'c'].map((name) => ({ ...original[0]!, name }))
  const paused = Promise.withResolvers<void>()
  const started: string[] = []
  const rows = []
  const schedule = paired(
    tasks,
    target,
    2,
    async (agent, task) => {
      started.push(task.name + agent)
      if (started.length === 1) await paused.promise
      return result(agent, task.name)
    },
    2,
  )
  for await (const row of schedule) {
    rows.push(row)
    if (rows.length === 4) {
      paused.resolve()
      assert.deepEqual(started, ['afocus', 'bpi', 'bfocus', 'cfocus', 'cpi'])
    }
  }
  assert.deepEqual(
    rows.slice(0, 6).map((r) => r.task + r.agent),
    ['bpi', 'bfocus', 'cfocus', 'cpi', 'afocus', 'api'],
  )
  assert.ok(rows.slice(6).every((r) => r.round === 2))
  for (const { name } of tasks)
    assert.deepEqual(
      rows.filter((r) => r.task === name).map((r) => r.agent),
      name === 'b' ? ['pi', 'focus', 'focus', 'pi'] : ['focus', 'pi', 'pi', 'focus'],
    )
  assert.equal(summarize(rows).jobs, 2)
  const [first, ...rest] = rows
  for (const jobs of [undefined, 1, 5])
    assert.throws(() => summarize([{ ...first, jobs }, ...rest]))
})

test('a failed trial stops scheduling and waits for other in-flight attempts', async () => {
  const calls: string[] = []
  const tasks = ['a', 'b', 'c'].map((name) => ({ ...original[0]!, name }))
  const schedule = paired(
    tasks,
    target,
    2,
    async (_, task) => {
      calls.push(task.name)
      if (task.name === 'a') throw Error('first failure')
      await new Promise<void>((resolve) => setImmediate(resolve))
      calls.push('settled')
      throw Error('later failure')
    },
    2,
  )
  await assert.rejects(collect(schedule), /first failure/)
  assert.deepEqual(calls, ['a', 'b', 'settled'])
})

test('the run plan detects truncation at a complete pair, task or round and rejects spliced runs', async () => {
  const run = () =>
    collect(paired(original, target, 2, async (agent, task) => result(agent, task.name)))
  const rows = await run()
  assert.throws(() => summarize(rows.slice(0, 2)), /plan/i)
  assert.throws(() => summarize(rows.slice(0, 4)), /plan/i)
  assert.throws(() => summarize(rows.filter((r) => r.task === 'tuple-index')), /plan/i)
  const other = await run()
  assert.throws(() => summarize([...rows.slice(0, 4), ...other.slice(4)]), /run/i)
  assert.throws(() => summarize([{ ...rows[0], plannedTasks: 1 }, ...rows.slice(1)]))
  assert.throws(() => summarize(rows.map((r) => ({ ...r, plannedRounds: undefined }))))
  const report = summarize(rows.toReversed())
  assert.equal(report.jobs, 1)
  assert.equal(summarize(rows.map((row) => ({ ...row, jobs: undefined }))).jobs, 1)
  assert.equal(report.planMatched, true)
  assert.equal(report.runId, rows[0]!.runId)
  assert.equal(rows[0]!.plannedTasks, 2)
  assert.equal(rows[0]!.plannedRounds, 2)
  assert.notEqual(report.runId, summarize(other).runId)
})

test('older reports retain metrics and explicitly flag the unverified plan', async () => {
  const rows = await collect(
    paired(original, target, 1, async (agent, task) => result(agent, task.name)),
  )
  const old = rows.map((row) => ({
    ...row,
    runId: undefined,
    plannedTasks: undefined,
    plannedRounds: undefined,
  }))
  assert.equal(summarize(old).environmentMatched, true)
  for (const report of [summarize(old), summarize(sample())]) {
    assert.equal(report.planMatched, false)
    assert.equal(report.runId, null)
  }
  assert.throws(() => summarize([rows[0], ...old.slice(1)]))
})

test('a report cannot mix models, endpoints or revisions of the same exercise', async () => {
  const rows = await collect(
    paired(original, target, 1, async (agent, task) => result(agent, task.name)),
  )
  const report = summarize(rows)
  assert.equal(report.environmentMatched, true)
  assert(!JSON.stringify(rows).includes(target.key))
  assert(!JSON.stringify(rows).includes(target.url))
  for (const mismatch of [
    { model: 'other' },
    { endpointHash: 'a'.repeat(64) },
    { taskHash: 'b'.repeat(64) },
    { model: undefined },
    { endpointHash: undefined, taskHash: undefined, model: undefined },
  ]) {
    assert.throws(() => summarize([{ ...rows[0], ...mismatch }, ...rows.slice(1)]))
  }
  assert.equal(summarize(sample()).environmentMatched, false)
})

// Same total tokens, 5 vs 4 successes. Failure costs change the price of each success.
function sample() {
  return Array.from({ length: 10 }, (_, i) => [
    { round: 1, ...result('pi', String(i), i < 4) },
    { round: 1, ...result('focus', String(i), i < 5), ms: 85 },
  ]).flat()
}

test('reports retain confirmed attachment counts for the SDK side only', () => {
  const rows = sample().map((row) =>
    row.agent === 'pi'
      ? row
      : {
          ...row,
          focusedFiles: 2,
          focusReadsBeforeWrite: row.task === '0' ? 3 : 0,
        },
  )
  const result = summarize(rows)
  assert.ok('pi' in result)
  assert.equal(result.focus.focusedFiles, 20)
  assert.equal(result.focus.focusReadsBeforeWrite, 3)
  assert.equal(result.focus.attemptsWithFocusReads, 1)
  assert.ok(!('focusedFiles' in result.pi))
  assert.throws(() => summarize(rows.map((row) => ({ ...row, focusedFiles: 0 }))), /attachment/)
  assert.throws(
    () =>
      summarize(
        rows.map((row) => (row.agent === 'focus' ? { ...row, focusedFiles: undefined } : row)),
      ),
    /attachment/,
  )
})

test('repository map counts are absent on legacy logs and clients without SDK receipts', () => {
  const rows = sample().map((r) =>
    r.agent === 'focus' ? { ...r, repoMapSent: r.task === '0' } : r,
  )
  const result = summarize(rows)
  assert.ok('pi' in result)
  assert.equal(result.focus.attemptsWithRepoMap, 1)
  assert.equal(result.focus.mapEligibleAttempts, 10)
  assert.ok(!('attemptsWithRepoMap' in result.pi))
  const legacy = summarize(sample())
  assert.ok('pi' in legacy && !('attemptsWithRepoMap' in legacy.focus))
  assert.throws(() => summarize(rows.map((row) => ({ ...row, repoMapSent: true }))), /map/i)
})

test('generic projects preview independently and count map usage only on eligible attempts', async () => {
  const plan = cli('--list', '--generics', '--repeat', '3', '--jobs', '3')
  assert.equal(plan.status, 0, plan.stderr)
  const { tasks, maxRequests } = JSON.parse(plan.stdout)
  assert.deepEqual(tasks, ['event-router', 'batch-receipts', 'search-facets', 'report-columns'])
  assert.equal(maxRequests, 288)
  assert.notEqual(cli('--list', '--generics', '--navigation').status, 0)
  const rows = tasks.flatMap((task: string, i: number) => [
    { round: 1, ...result('pi', task) },
    { round: 1, ...result('focus', task), ...(i % 2 && { repoMapSent: i === 1 }) },
  ])
  await using dir = await mkdtempDisposable(join(tmpdir(), 'aicode-generics-'))
  const log = join(dir.path, 'rows.jsonl')
  const html = join(dir.path, 'report.html')
  await writeFile(log, rows.map((row: unknown) => JSON.stringify(row)).join('\n'))
  const report = cli('--report', log, '--html', html)
  assert.equal(report.status, 0, report.stderr)
  const summary = JSON.parse(report.stdout)
  assert.equal(summary.focus.attemptsWithRepoMap, 1)
  assert.equal(summary.focus.mapEligibleAttempts, 2)
  assert.ok(!('mapEligibleAttempts' in summary.pi))
  const page = await readFile(html, 'utf8')
  assert.match(page, /"mapEligibleAttempts":2/)
  assert.match(page, /r\.mapEligibleAttempts/)
})

test('paired summary includes failures and keeps the development thresholds separate from sample size', () => {
  const rows = sample()
  const report = summarize(rows)
  assert.ok('pi' in report)
  assert.deepEqual(summarize(rows.toReversed()), report)
  assert.equal(report.pairs, 10)
  assert.equal(report.focus.passed, 5)
  assert.equal(report.pi.passed, 4)
  assert.equal(report.focus.tokensPerSuccess, 200)
  assert.equal(report.pi.tokensPerSuccess, 250)
  assert.equal(report.focus.ms, 850)
  assert.equal(report.passGainPp, 10)
  assert.equal(report.tokenSavingsPct, 20)
  assert.equal(report.timeSavingsPct, 15)
  assert.equal(report.developmentGate, true)
  assert.equal(report.sampleFloorMet, false)
  rows[1]!.input++
  const over = summarize(rows)
  assert.ok('pi' in over)
  assert.equal(over.developmentGate, false)
})

test('reports reject incomplete pairs, duplicate observations and invalid usage', () => {
  const rows = sample()
  assert.throws(() => summarize([]), /pair/)
  assert.throws(() => summarize(rows.slice(1)), /pair/)
  assert.throws(() => summarize([rows[1], ...rows.slice(1)]), /duplicate/i)
  assert.throws(
    () => summarize([...rows, ...rows.slice(2).map((r) => ({ ...r, round: 2 }))]),
    /pair/,
  )
  const replace = (change: object) => summarize([{ ...rows[0], ...change }, ...rows.slice(1)])
  assert.throws(() => replace({ unmetered: 3 }))
  assert.throws(() => replace({ denied: 1 }))
  assert.throws(() => replace({ answered: false }))
  assert.throws(() => replace({ requests: 13 }))
})

test('paired costs compare identical successes independently of total cost or row order', () => {
  const rows = sample()
  const report = summarize(rows.toReversed())
  assert.ok('pi' in report)
  assert.deepEqual(report.outcomes, { both: 4, focusOnly: 1, piOnly: 0, neither: 5 })
  assert.equal(report.shared.focus.tokens, 400)
  assert.equal(report.shared.pi.ms, 400)
  assert.equal(report.shared.focus.ms, 340)
  const repeat = rows.map((row) => ({
    ...row,
    round: 2,
    status: row.agent === 'pi' ? 'passed' : 'assertions',
  }))
  const mixed = summarize([...rows, ...repeat])
  assert.ok('pi' in mixed)
  assert.deepEqual(mixed.outcomes, { both: 4, focusOnly: 1, piOnly: 10, neither: 5 })
  assert.equal(mixed.shared.focus.requests, 8)
})

function cli(...args: string[]) {
  const { SystemRoot, PATH } = process.env
  return spawnSync(process.execPath, ['bench/paired.ts', ...args], {
    env: { SystemRoot, PATH },
    encoding: 'utf8',
    timeout: 30000,
    windowsHide: true,
  })
}

test('the paired CLI previews the requested sample offline and needs explicit consent to run', () => {
  const first = cli('--list')
  assert.equal(first.status, 0, first.stderr)
  assert.deepEqual(JSON.parse(first.stdout).tasks, [
    'tuple-index',
    'request-union',
    'fest-optional',
    'fest-exclusive',
  ])
  const extended = cli('--list', '--extended', '--repeat', '3')
  assert.equal(extended.status, 0, extended.stderr)
  assert.equal(JSON.parse(extended.stdout).tasks.length, 10)
  assert.equal(JSON.parse(extended.stdout).maxRequests, 720)
  const full = cli('--list', '--full', '--repeat', '3', '--jobs', '4')
  assert.equal(full.status, 0, full.stderr)
  const plan = JSON.parse(full.stdout)
  assert.equal(new Set(plan.tasks).size, 30)
  assert.equal(plan.maxRequests, 2160)
  assert.equal(plan.jobs, 4)
  assert.equal(JSON.parse(first.stdout).jobs, 1)
  assert.notEqual(cli('--list', '--jobs', '5').status, 0)
  assert.deepEqual(plan.tasks.slice(0, 10), JSON.parse(extended.stdout).tasks)
  assert.notEqual(cli('--list', '--full', '--extended').status, 0)
  const projects = cli('--list', '--projects', '--repeat', '3', '--jobs', '3')
  assert.equal(projects.status, 0, projects.stderr)
  const suite = JSON.parse(projects.stdout)
  assert.equal(suite.tasks.length, 6)
  assert.ok(suite.tasks.includes('event-router'))
  assert.equal(suite.maxRequests, 432)
  assert.notEqual(cli('--list', '--projects', '--full').status, 0)
  assert.notEqual(cli('--list', '--projects', '--task', 'tuple-index').status, 0)
  const navigation = cli('--list', '--navigation', '--repeat', '3', '--jobs', '3')
  assert.equal(navigation.status, 0, navigation.stderr)
  const routes = JSON.parse(navigation.stdout)
  assert.deepEqual(routes.tasks, [
    'page-window',
    'audit-redaction',
    'batch-receipts',
    'dispatch-outcome',
  ])
  assert.equal(routes.maxRequests, 288)
  assert.notEqual(cli('--list', '--projects', '--navigation').status, 0)
  assert.notEqual(cli('--list', '--navigation', '--task', 'service-adapter').status, 0)
  const one = cli('--list', '--task', 'tuple-index', '--repeat', '1')
  assert.deepEqual(JSON.parse(one.stdout).tasks, ['tuple-index'])
  assert.equal(JSON.parse(one.stdout).maxRequests, 24)
  const refused = cli('--task', 'tuple-index')
  assert.notEqual(refused.status, 0)
  assert.match(refused.stderr, /--run/)
})

test('offline report reads disjoint JSONL files and refuses a partial run or execution flags', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'aicode-paired-'))
  const rows = sample()
  const paths = await Promise.all(
    ['pi', 'focus'].map(async (agent) => {
      const path = join(dir.path, agent + '.jsonl')
      await writeFile(
        path,
        '\ufeff' +
          rows
            .filter((r) => r.agent === agent)
            .map((row) => JSON.stringify(row))
            .join('\r\n') +
          '\r\n',
        agent === 'pi' ? 'utf16le' : 'utf8',
      )
      return path
    }),
  )
  const report = cli('--report', ...paths)
  assert.equal(report.status, 0, report.stderr)
  assert.deepEqual(JSON.parse(report.stdout), summarize(rows))
  assert.notEqual(cli('--report', paths[0]!).status, 0)
  assert.notEqual(cli('--report', ...paths, '--run').status, 0)
})

test('lack of metering or successful runs prevents claiming token savings', () => {
  const rows = sample()
  const [first] = rows
  first!.unmetered = 1
  const report = summarize(rows)
  assert.ok('pi' in report)
  assert.equal(report.developmentGate, false)
  assert.equal(report.pi.tokensPerSuccess, null)
  assert.equal(report.tokenSavingsPct, null)
  const failed = summarize(rows.map((r) => ({ ...r, status: 'assertions', unmetered: 0 })))
  assert.ok('pi' in failed)
  assert.equal(failed.tokenSavingsPct, null)
  assert.equal(failed.developmentGate, false)
})

async function versionRows() {
  const tasks = ['repair', 'regress', 'idle', 'correct'].map((name) => ({ ...original[0]!, name }))
  return collect(
    paired(
      tasks,
      target,
      1,
      async (agent, task) => {
        const baseline = agent === 'pi'
        const passed = task.name === 'correct' || (task.name === 'repair' && !baseline)
        return {
          ...result(agent, task.name, passed),
          agent: baseline ? 'baseline-focus' : 'focus',
          changed: task.name === 'idle' ? 0 : 1,
          firstEdit: task.name === 'idle' ? null : task.name === 'repair' ? 'assertions' : 'passed',
          firstEditRequest: task.name === 'idle' ? null : 1,
        }
      },
      4,
    ),
  ).then((rows) =>
    rows.map((row) => ({ ...row, currentVersion: '0.2.0-rc.18', baselineVersion: '0.2.0-rc.17' })),
  )
}

test('a version comparison identifies both SDKs and separates repairs, regressions and non-edits', async () => {
  const rows = await versionRows()
  const summary = summarize(rows.toReversed())
  assert.ok('baseline' in summary)
  assert.equal(summary.comparison, 'aicode-versions')
  assert.equal(summary.current.version, '0.2.0-rc.18')
  assert.equal(summary.baseline.version, '0.2.0-rc.17')
  assert.equal(summary.baseline.agent, 'baseline-focus')
  assert.deepEqual(summary.outcomes, { both: 1, neither: 2, currentOnly: 1, baselineOnly: 0 })
  assert.equal(summary.shared.current.requests, 2)
  assert.equal(summary.shared.baseline.requests, 2)
  assert.ok(!('pi' in summary))
  assert.ok(!('developmentGate' in summary))
  assert.equal(summary.current.passed, 2)
  assert.equal(summary.baseline.passed, 1)
  assert.equal(summary.current.repaired, 1)
  assert.equal(summary.baseline.repaired, 0)
  for (const group of [summary.current, summary.baseline]) {
    assert.equal(group.noEdit, 1)
    assert.equal(group.interrupted, 0)
    assert.equal(group.firstEditPassed, 2)
    assert.equal(group.lostAfterPass, 1)
    assert.equal(group.requests, 8)
    assert.equal(group.tokens, 400)
    assert.equal(group.ms, 400)
  }
  const [first, ...rest] = rows
  for (const change of [
    { agent: 'pi' },
    { currentVersion: '0.2.0-rc.19' },
    { baselineVersion: undefined },
    { firstEditRequest: 0 },
    { firstEditRequest: 3 },
    { firstEdit: null },
    { firstEdit: undefined, firstEditRequest: undefined },
  ])
    assert.throws(() => summarize([{ ...first, ...change }, ...rest]))
  assert.throws(() =>
    summarize(rows.map((row) => ({ ...row, currentVersion: row.baselineVersion }))),
  )
  assert.throws(() =>
    summarize(
      rows.map((row) => ({ ...row, currentVersion: undefined, baselineVersion: undefined })),
    ),
  )
  assert.throws(() => summarize(rows.filter((row) => row.task !== 'idle')))
})

test('an interrupted first batch with disk changes is neither graded nor counted as idle', async () => {
  const rows = await versionRows()
  const interrupted = rows.map((row) =>
    row.agent === 'focus' && row.task === 'idle'
      ? { ...row, status: 'agent', changed: 1, answered: false, incomplete: 'timeout' }
      : row,
  )
  const summary = summarize(interrupted)
  assert.ok('baseline' in summary)
  assert.equal(summary.current.interrupted, 1)
  assert.equal(summary.current.noEdit, 0)
  assert.equal(summary.current.firstEditPassed, 2)
  assert.equal(summary.current.repaired, 1)
  assert.equal(summary.baseline.interrupted, 0)
  assert.equal(summary.baseline.noEdit, 1)
  assert.throws(() => summarize(rows.map((r) => ({ ...r, changed: 1 }))), /first edit/)
})

test('CLI previews the SDK pair and generates an offline dashboard with correctly named versions', async () => {
  const plan = cli('--list', '--baseline', '--full', '--repeat', '1')
  assert.equal(plan.status, 0, plan.stderr)
  assert.deepEqual(JSON.parse(plan.stdout).agents, ['focus', 'baseline-focus'])
  assert.equal(JSON.parse(plan.stdout).maxRequests, 720)
  await using dir = await mkdtempDisposable(join(tmpdir(), 'aicode-versions-'))
  const input = join(dir.path, 'rows.jsonl')
  const rows = await versionRows()
  await writeFile(input, rows.map((row) => JSON.stringify(row)).join('\n'))
  const report = cli('--report', input)
  assert.equal(report.status, 0, report.stderr)
  assert.deepEqual(JSON.parse(report.stdout), summarize(rows))
  const html = cli('--report', input, '--html', join(dir.path, 'report.html'))
  assert.equal(html.status, 0, html.stderr)
  const page = await readFile(join(dir.path, 'report.html'), 'utf8')
  const block = page.match(/<script id="records"[^>]*>([^<]+)<\/script>/)
  assert.ok(block)
  const { summary, pairs } = JSON.parse(block[1]!)
  assert.deepEqual(summary, summarize(rows))
  assert.equal(pairs.length, 4)
  for (const pair of pairs) {
    assert.equal(pair.current.agent, 'focus')
    assert.equal(pair.baseline.agent, 'baseline-focus')
    assert.equal(pair.current.task, pair.baseline.task)
    assert.equal(pair.current.firstEditRequest, pair.current.task === 'idle' ? null : 1)
  }
})

test('offline dashboard includes only validated results and never overwrites an existing file', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'aicode-dashboard-'))
  const input = join(dir.path, 'rows.jsonl')
  const output = join(dir.path, 'report.html')
  const tasks = sample()
    .slice(0, 2)
    .map((r) => ({
      ...r,
      task: '</script><b>marker</b>',
      unrelated: 'never-copy-this',
      diagnostics: [{ location: 'checks', code: 2578, count: 2, message: 'never-copy-this' }],
    }))
  await writeFile(input, tasks.map((t) => JSON.stringify(t)).join('\n'))
  const result = cli('--report', input, '--html', output)
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(JSON.parse(result.stdout), summarize(tasks))
  const html = await readFile(output, 'utf8')
  assert.match(html, /marker/)
  assert.match(html, /"code":2578/)
  assert.doesNotMatch(html, /never-copy-this|<b>marker|<script src/i)
  assert.notEqual(cli('--report', input, '--html', input).status, 0)
  assert.notEqual(cli('--list', '--html', output).status, 0)
})
