import assert from 'node:assert/strict'
import test from 'node:test'
import type { Task } from '../bench/eval/cases.ts'
import { runSuite } from '../bench/eval/runner.ts'

const task = (name: string): Task => ({
  name,
  prompt: 'Change Flag to true.',
  files: { 'flag.ts': 'export type Flag = false' },
  examples: "import type { Flag } from './flag'\nconst flag: Flag = true",
  assertions: "import type { Flag } from './flag'\ntype Assert = Check<Equal<Flag, true>>",
})
const usage = { input: 20, output: 3, cached: 7 }
const done = { content: 'done', calls: [], usage }
const send = async () => new Response('ok')
const ignore = () => {}

test('repeat summaries distinguish consistent success from intermittent failures and add usage once', async () => {
  const sequence = ['pass', 'pass', 'pass', 'assertions', 'pass', 'agent']
  const attempts: string[] = []
  const result = await runSuite(
    [task('first'), task('second')],
    { repeat: 3 },
    (transport) => {
      const outcome = sequence.shift()
      let edited = false
      return {
        async complete() {
          await transport('https://fixture.invalid')
          if (outcome === 'agent') return { ...done, content: '' }
          if (outcome !== 'pass' || edited) return done
          edited = true
          return {
            content: '',
            calls: [
              {
                id: 'fix',
                name: 'edit',
                arguments: JSON.stringify({ path: 'flag.ts', old: 'false', new: 'true' }),
              },
            ],
            usage,
          }
        },
      }
    },
    (trial) => attempts.push(trial.task + trial.attempt),
    send,
  )
  assert.deepEqual(attempts, ['first1', 'second1', 'first2', 'second2', 'first3', 'second3'])
  assert.equal(result.passed, 4)
  assert.equal(result.failed, 2)
  assert.deepEqual(result.failures, { assertions: 1, agent: 1 })
  assert.equal(result.aborted, 0)
  assert.equal(result.untested, 0)
  assert.equal(result.stopped, undefined)
  assert.equal(result.requests, 10)
  assert.equal(result.tokens, 230)
  assert.deepEqual(result.usage, { input: 200, output: 30, cached: 70 })
  assert.deepEqual(
    result.byTask.map((row) => row.task),
    ['first', 'second'],
  )
  const [first, second] = result.byTask
  assert.ok(first && second)
  assert.equal(first.allPassed, true)
  assert.equal(first.passed, 3)
  assert.equal(first.requests, 6)
  assert.equal(first.tokens, 138)
  assert.equal(first.estimated, false)
  assert.equal(second.allPassed, false)
  assert.equal(second.passed, 1)
  assert.equal(second.failed, 2)
  assert.deepEqual(second.failures, result.failures)
  assert.deepEqual(second.usage, { input: 80, output: 12, cached: 28 })
  assert.equal(first.ms + second.ms, result.ms)
})

test('a global cap separates an interrupted trial from failures and trials that never started', async () => {
  const result = await runSuite(
    [task('first'), task('middle'), task('last')],
    { repeat: 2, maxRequests: 3 },
    (transport) => ({
      async complete() {
        await transport('https://fixture.invalid')
        await transport('https://fixture.invalid')
        return done
      },
    }),
    ignore,
    send,
  )
  assert.equal(result.stopped, 'requests')
  assert.equal(result.attempted, 2)
  assert.equal(result.failed, 1)
  assert.equal(result.aborted, 1)
  assert.equal(result.untested, 4)
  assert.deepEqual(result.failures, { assertions: 1 })
  const [first, middle, last] = result.byTask
  assert.ok(first && middle && last)
  assert.equal(first.allPassed, false)
  assert.equal(middle.aborted, 1)
  assert.equal(middle.estimated, true)
  assert.equal(middle.requests, 1)
  assert.equal(middle.allPassed, null)
  assert.equal(last.attempted, 0)
  assert.equal(last.untested, 2)
  assert.equal(last.failed, 0)
  assert.equal(last.allPassed, null)
  assert.equal(last.tokens, 0)
})

test('token preflight preserves legacy attempted count without misreporting a failed solution', async () => {
  const result = await runSuite(
    [task('blocked')],
    { maxTokens: 1, repeat: 2 },
    () => ({
      async complete() {
        throw Error('Unexpected model request')
      },
    }),
    ignore,
  )
  assert.equal(result.stopped, 'tokens')
  assert.equal(result.attempted, 1)
  assert.equal(result.failed, 0)
  assert.equal(result.aborted, 1)
  assert.equal(result.untested, 1)
  assert.equal(result.byTask[0]?.allPassed, null)
  assert.equal(result.tokens, 0)
})

test('using the final available request successfully leaves later trials untested', async () => {
  const ready = { ...task('ready'), files: { 'flag.ts': 'export type Flag = true' } }
  const result = await runSuite(
    [ready],
    { repeat: 2, maxRequests: 1 },
    (transport) => ({
      async complete() {
        await transport('https://fixture.invalid')
        return done
      },
    }),
    ignore,
    send,
  )
  assert.equal(result.stopped, 'requests')
  assert.equal(result.passed, 1)
  assert.equal(result.failed, 0)
  assert.equal(result.aborted, 0)
  assert.equal(result.untested, 1)
  assert.equal(result.byTask[0]?.allPassed, null)
})

test('a per-trial request cap counts as a failure and leaves the next trial available', async () => {
  const result = await runSuite(
    [task('retry'), task('retry')],
    { contracts: true },
    (transport) => ({
      async complete() {
        for (let i = 0; i < 13; i++) await transport('https://fixture.invalid')
        return done
      },
    }),
    ignore,
    send,
  )
  assert.equal(result.byTask.length, 1)
  assert.equal(result.byTask[0]?.total, 2)
  assert.equal(result.byTask[0]?.requests, 24)
  assert.deepEqual(result.failures, { requests: 2 })
  assert.equal(result.stopped, 'requests')
  assert.equal(result.aborted, 0)
})

test('test-first passes through to the harness without changing the user prompt', async () => {
  const prompts: string[] = []
  const enabled: boolean[] = []
  for (const testFirst of [false, true]) {
    const result = await runSuite(
      [task('mode')],
      testFirst ? { testFirst } : {},
      () => ({
        async complete({ messages, tools }) {
          prompts.push(messages.find((message) => message.role === 'user')!.content)
          enabled.push(tools.some((t) => t.name === 'type_cases'))
          return done
        },
      }),
      (trial) => {
        assert.equal(trial.testFirst, testFirst)
        assert.equal(trial.typeCases?.latest, testFirst ? null : undefined)
      },
    )
    assert.equal(result.testFirst, testFirst)
  }
  assert.deepEqual(enabled, [false, true])
  assert.equal(prompts[0], prompts[1])
})

test('type case telemetry reports counts and the final result without recording assertions', async () => {
  const cases = {
    setup: "import type { Flag } from './flag'",
    cases: [{ name: 'private-assertion-name', actual: 'Flag', expected: 'true' }],
  }
  const fix = { path: 'flag.ts', old: 'false', new: 'true' }
  const calls = [
    { name: 'type_cases', id: 'register', arguments: JSON.stringify(cases) },
    { name: 'edit', id: 'fix', arguments: JSON.stringify(fix) },
  ]
  const result = await runSuite(
    [task('mode')],
    { testFirst: true },
    () => ({
      async complete() {
        const call = calls.shift()
        return call ? { content: '', calls: [call], usage } : done
      },
    }),
    (trial) => {
      assert.deepEqual(trial.typeCases, {
        baseline: 1,
        rechecks: 1,
        revisions: 0,
        latest: { passed: 1, total: 1 },
      })
      assert.doesNotMatch(JSON.stringify(trial), /private-assertion-name|import type/)
    },
  )
  assert.equal(result.passed, 1)
})

test('an unmet type case is a verification failure even if the hidden grader would also fail', async () => {
  const submissions = ['false', 'true']
  const result = await runSuite(
    [task('unmet')],
    { testFirst: true },
    () => ({
      async complete() {
        const expected = submissions.shift()
        if (!expected) return done
        const args = {
          setup: "import type { Flag } from './flag'",
          cases: [{ name: 'flag', actual: 'Flag', expected }],
          reason:
            expected === 'true' ? 'Check the requested value, not the original value.' : undefined,
        }
        const call = { name: 'type_cases', id: expected, arguments: JSON.stringify(args) }
        return { content: '', calls: [call], usage }
      },
    }),
    (trial) => {
      assert.match(trial.error ?? '', /^Fix type cases before finishing:/)
      assert.ok(trial.diagnostic)
      assert.equal(trial.typeCases?.revisions, 1)
      assert.deepEqual(trial.typeCases?.latest, { passed: 0, total: 1 })
    },
  )
  assert.deepEqual(result.failures, { verification: 1 })
  assert.deepEqual(result.byTask[0]?.failures, { verification: 1 })
})
