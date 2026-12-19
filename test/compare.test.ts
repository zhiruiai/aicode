import assert from 'node:assert/strict'
import { mkdtempDisposable, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { broker } from '../bench/compare/broker.ts'
import { generics } from '../bench/compare/generics.ts'
import { metrics } from '../bench/compare/metrics.ts'
import { trial } from '../bench/compare/trial.ts'
import type { Task } from '../bench/eval/cases.ts'
import { boot, permissions, toolkit } from '../src/index.ts'

test('the comparison endpoint counts failed requests and retries, rejects untrusted calls and withholds credentials', async () => {
  const inputs: Request[] = []
  await using service = await broker(
    { url: 'https://fixture.invalid/v1', model: 'fixed', key: 'never-echo' },
    AbortSignal.timeout(30000),
    async (url, init) => {
      inputs.push(new Request(url, init))
      if (inputs.length === 1) return new Response('never-echo', { status: 502 })
      return Response.json({
        choices: [{ message: { content: 'done' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 12, completion_tokens: 4 },
      })
    },
  )
  const send = (token: string) =>
    fetch(service.url + '/chat/completions', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'x-secret': 'local-only' },
      body: JSON.stringify({ model: 'fixed', messages: [{ role: 'user', content: 'job' }] }),
    })
  assert.equal((await send('bad')).status, 403)
  const first = await send(service.token)
  assert.equal(first.status, 502)
  assert.ok(!(await first.text()).includes('never-echo'))
  for (let i = 1; i < 12; i++) assert.equal((await send(service.token)).status, 200)
  assert.equal((await send(service.token)).status, 403)
  assert.equal(inputs.length, 12)
  assert.equal(inputs[0]!.headers.get('x-secret'), null)
  assert.equal(inputs[0]!.headers.get('authorization'), 'Bearer never-echo')
  assert.equal(service.stats.requests, 12)
  assert.equal(service.stats.input, 132)
  assert.equal(service.stats.output, 44)
  assert.equal(service.stats.denied, 1)
  assert.equal(service.stats.unmetered, 1)
})

test('the comparative run uses streamed usage and scores actual edits against isolated assertions', async () => {
  const job: Task = {
    name: 'fixture',
    prompt: 'Fix Flag to true',
    files: { 'flag.ts': 'export type Flag = false' },
    assertions: "import type {Flag} from './flag'\ntype SecretCheck = Check<Equal<Flag,true>>",
    examples: 'excluded',
  }
  let n = 0
  const result = await trial(
    'aicode',
    job,
    { model: 'test', key: 'never-echo', url: 'https://fixture.invalid/v1' },
    async (_url, init) => {
      assert.doesNotMatch(String(init!.body), /SecretCheck|excluded|held-out/)
      const delta =
        ++n === 1
          ? {
              tool_calls: [
                {
                  index: 0,
                  id: 'edit1',
                  function: {
                    name: 'edit',
                    arguments: JSON.stringify({ path: 'flag.ts', old: 'false', new: 'true' }),
                  },
                },
              ],
            }
          : { content: 'done' }
      const frame = {
        choices: [{ delta, finish_reason: n === 1 ? 'tool_calls' : 'stop' }],
        usage: null,
      }
      const stats = { choices: [], usage: { prompt_tokens: 90, completion_tokens: 5 } }
      return new Response(
        'data: ' +
          JSON.stringify(frame) +
          '\n\ndata: ' +
          JSON.stringify(stats) +
          '\n\ndata: [DONE]\n\n',
        { headers: { 'content-type': 'text/event-stream' } },
      )
    },
  )
  assert.equal(result.status, 'passed')
  assert.equal(result.changed, 1)
  assert.equal(result.requests, 2)
  assert.equal(result.input + result.output, 190)
  assert.equal(result.unmetered, 0)
  assert.equal(result.toolCalls, 1)
  assert.deepEqual(result.tools, { edit: 1 })
  assert.equal(result.toolErrors, 0)
  assert.equal(result.incomplete, null)
  assert.equal(result.emptyResponse, false)
})

test('an answer without a working edit is rejected even on a clean process exit', async () => {
  const job: Task = {
    name: 'broken',
    prompt: 'fix',
    files: { 'a.ts': 'const x: number = false' },
    assertions: '',
    examples: '',
  }
  const result = await trial(
    'aicode',
    job,
    { url: 'https://fixture.invalid', model: 'example', key: 'never-echo' },
    async () =>
      Response.json({ choices: [{ message: { content: 'fixed' }, finish_reason: 'stop' }] }),
  )
  assert.equal(result.status, 'assertions')
  assert.equal(result.unmetered, 1)
  assert.equal(result.incomplete, null)
})

const job: Task = {
  name: 'retry',
  prompt: 'Set Flag to true',
  files: { 'private.ts': 'export type Flag = false\nexport type More = 1' },
  assertions: "import type {Flag} from './private'\ntype Test = Check<Equal<Flag,true>>",
  examples: '',
}
const target = { model: 'private-model', key: 'secret-key', url: 'https://fixture.invalid/v1' }
const answer = (content: string, finish_reason = 'stop') =>
  Response.json({ choices: [{ message: { content }, finish_reason }] })
const action = (name: string, args: object) => ({ name, arguments: JSON.stringify(args) })
const read = action('read', { path: 'private.ts' })
const fix = action('edit', { path: 'private.ts', old: 'false', new: 'true' })
function calls(...entries: ReturnType<typeof action>[]) {
  const tool_calls = entries.map((fn, i) => ({ id: 'call-' + i, type: 'function', function: fn }))
  return Response.json({ choices: [{ message: { tool_calls }, finish_reason: 'tool_calls' }] })
}

test('focus metrics count the four visible files without an unsolicited candidate', async () => {
  const replies = [
    calls(action('list', {})),
    calls(action('read', { path: 'listeners.ts' })),
    answer('done'),
  ]
  let prompt = ''
  const row = await trial('focus', generics[0]!, target, async (_, init) => {
    prompt ||= JSON.parse(String(init?.body)).messages[1].content
    return replies.shift()!
  })
  assert.match(prompt, /Complete files /)
  assert.doesNotMatch(prompt, /Candidate passes/)
  assert.equal(row.focusedFiles, 4)
  assert.equal(row.focusReadsBeforeWrite, 1)
})

test('counts requested tools including coalesced and denied calls, retaining no model-controlled names', async () => {
  const replies = [
    calls(read, read, action('read', { path: 'private.ts', start: 2 })),
    calls(action('read', { path: './private.ts', limit: 2 }), action('private_tool', {})),
    calls(fix, read, action('read', { path: 'absent.ts' })),
    answer('private answer'),
  ]
  const result = await trial('aicode', job, target, async () => replies.shift()!)
  assert.equal(result.status, 'passed')
  assert.equal(result.toolCalls, 8)
  assert.equal(result.toolErrors, 2)
  assert.deepEqual(result.tools, { read: 6, other: 1, edit: 1 })
  assert.equal(result.repeatReads, 2)
  assert.doesNotMatch(JSON.stringify(result), /private|absent|secret-key|Flag|export type/)
})

test('observes a recovered empty reply without turning it into an incomplete task', async () => {
  const replies = [calls(fix), answer('  '), answer('done')]
  const result = await trial('focus', job, target, async () => replies.shift()!)
  assert.equal(result.status, 'passed')
  assert.equal(result.requests, 3)
  assert.equal(result.toolCalls, 1)
  assert.equal(result.emptyResponse, true)
  assert.equal(result.incomplete, null)
})

test('distinguishes empty, incomplete and looping answers without logging response text', async () => {
  const empty = await trial('aicode', job, target, async () => answer(''))
  assert.equal(empty.status, 'agent')
  assert.equal(empty.emptyResponse, true)
  assert.equal(empty.incomplete, 'empty')
  const partial = await trial('focus', job, target, async () => answer('private output', 'length'))
  assert.equal(partial.status, 'agent')
  assert.equal(partial.incomplete, 'length')
  assert.equal(partial.emptyResponse, false)
  assert.doesNotMatch(JSON.stringify(partial), /private|secret-key/)
  const loop = await trial('aicode', job, target, async () => calls(read))
  assert.equal(loop.incomplete, 'loop')
  assert.equal(loop.requests, 3)
  assert.equal(loop.toolCalls, 2)
  assert.equal(loop.repeatReads, 1)
})

test('instrumentation leaves the twelve-request cap and final tool prohibition intact', async () => {
  let replies = 0
  const result = await trial('aicode', job, target, async () => {
    replies++
    return replies === 12
      ? calls(fix)
      : calls(action('read', { path: 'private.ts', limit: 1 + (replies % 2) }))
  })
  assert.equal(replies, 12)
  assert.equal(result.requests, 12)
  assert.equal(result.changed, 0)
  assert.equal(result.incomplete, 'steps')
  assert.equal(result.toolCalls, 11)
  assert.equal(result.repeatReads, 9)
  assert.deepEqual(result.tools, { read: 11 })
})

test('probe counts include automatic rechecks without conflating failed assertions with tool errors', async () => {
  const source =
    "import type {Flag} from './private'\ntype PrivateCheck = AICodeExpect<AICodeEqual<Flag,true>>"
  const replies = [calls(action('code', { op: 'probe', source })), calls(fix), answer('done')]
  const result = await trial('aicode', job, target, async () => replies.shift()!)
  assert.equal(result.status, 'passed')
  assert.equal(result.toolErrors, 0)
  assert.equal(result.probes, 2)
  assert.equal(result.passedProbes, 1)
  assert.equal(result.failedProbes, 1)
  assert.equal(result.rechecks, 1)
  assert.equal(result.caseRuns, 0)
  assert.equal(result.weakProbes, 0)
  assert.equal(result.fixes, 0)
  assert.doesNotMatch(JSON.stringify(result), /private|PrivateCheck|Flag|secret-key/)
})

test('reports only counts for optional probe alternatives and each named case phase', async () => {
  const ctx = await boot([permissions(), toolkit()])
  try {
    const stats = metrics()
    stats.attach(ctx)
    const signal = new AbortController().signal
    ctx.emit('code/probe', { passed: true, recheck: false }, signal)
    ctx.emit('code/probe', { passed: true, recheck: false, cached: true }, signal)
    ctx.emit('code/alternative', 'also-passed', signal)
    ctx.emit('code/probe', { passed: false, recheck: true }, signal)
    ctx.emit('code/alternative', 'fixes-failure', signal)
    ctx.emit('code/probe', { passed: true, recheck: false }, signal)
    for (const phase of ['baseline', 'recheck', 'revision', 'recheck'] as const)
      ctx.emit(
        'code/cases',
        { phase, passed: 0, total: 1, failed: ['private.ts'], reason: 'secret-key' },
        signal,
      )
    const report = stats.report(undefined, true, true, 0)
    assert.ok(report)
    assert.equal(report.probes, 3)
    assert.equal(report.cachedProbes, 1)
    assert.equal(report.weakProbes, 1)
    assert.equal(report.fixes, 1)
    assert.equal(report.caseRuns, 4)
    assert.equal(report.caseBaselines, 1)
    assert.equal(report.caseRechecks, 2)
    assert.equal(report.caseRevisions, 1)
    assert.doesNotMatch(JSON.stringify(report), /private|secret-key|fixes-failure|also-passed/)
  } finally {
    await ctx.fiber.dispose()
  }
})

test('baseline defaults remain pinned to rc.9 and rc.10 with later opt-in versions', async (t) => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'aicode-versions-'))
  for (const key of ['COMPARE_BASE', 'COMPARE_BASE_VERSION']) {
    const original = process.env[key]
    t.after(() => {
      if (original === undefined) delete process.env[key]
      else process.env[key] = original
    })
    delete process.env[key]
  }
  const sdk = new URL('../src/index.ts', import.meta.url).href
  const compare = async (agent: 'baseline' | 'baseline-focus', minor: number) => {
    const file = join(dir.path, agent + minor + '.mjs')
    await writeFile(
      file,
      `
      import { createHarness as create } from ${JSON.stringify(sdk)}
      export { modelFromEnv } from ${JSON.stringify(sdk)}
      export const version = '0.2.0-rc.${minor}'
      export function createHarness(options) {
        if (options.focus !== ${agent === 'baseline-focus'}) throw Error('Incorrect focus mode')
        if (${agent === 'baseline-focus' && minor >= 20}
          ? options.repoMap !== true : 'repoMap' in options) throw Error('Incorrect map option')
        return create(options)
      }
    `,
    )
    process.env.COMPARE_BASE = file
    const replies = [calls(fix), answer('done')]
    return trial(agent, { ...job, repoMap: true }, target, async () => replies.shift()!)
  }
  await assert.rejects(compare('baseline', 10), /rc\.9/)
  await assert.rejects(compare('baseline-focus', 9), /rc\.10/)
  await assert.rejects(compare('baseline-focus', 11), /rc\.10/)
  assert.equal((await compare('baseline', 9)).status, 'passed')
  const focus = await compare('baseline-focus', 10)
  assert.equal(focus.status, 'passed')
  assert.deepEqual(focus.tools, { edit: 1 })
  process.env.COMPARE_BASE_VERSION = '0.2.0-rc.10'
  assert.equal((await compare('baseline', 10)).status, 'passed')
  process.env.COMPARE_BASE_VERSION = '0.2.0-rc.11'
  for (const agent of ['baseline', 'baseline-focus'] as const) {
    await assert.rejects(compare(agent, 10), /rc\.11/)
    const result = await compare(agent, 11)
    assert.equal(result.status, 'passed')
    assert.equal(result.probes, 0)
    assert.equal(result.caseRuns, 0)
    assert.equal(result.weakProbes, 0)
    assert.equal(result.fixes, 0)
  }
  process.env.COMPARE_BASE_VERSION = '0.2.0-rc.9'
  await assert.rejects(compare('baseline-focus', 9), /COMPARE_BASE_VERSION/)
  for (const minor of [12, 13, 14, 15, 16, 17, 18, 19, 20, 21]) {
    process.env.COMPARE_BASE_VERSION = '0.2.0-rc.' + minor
    for (const agent of ['baseline', 'baseline-focus'] as const) {
      await assert.rejects(compare(agent, minor - 1), new RegExp('rc\\.' + minor))
      assert.equal((await compare(agent, minor)).status, 'passed')
    }
  }
  process.env.COMPARE_BASE_VERSION = '0.2.0-rc.22'
  await assert.rejects(compare('baseline', 22), /COMPARE_BASE_VERSION/)
})
