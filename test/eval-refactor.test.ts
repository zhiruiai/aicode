import assert from 'node:assert/strict'
import test from 'node:test'
import { refactor } from '../bench/eval/refactor.ts'
import { runCase, runSuite } from '../bench/eval/runner.ts'
import type { Task } from '../bench/eval/cases.ts'

function submit(task: Task, changes: Record<string, string>) {
  let first = true
  return runCase(
    task,
    {
      async complete({ messages, tools }) {
        assert.doesNotMatch(
          JSON.stringify(messages),
          /held-out|Check<Equal|hiddenRename|bench[\\/]eval/,
        )
        assert(!tools.some((t) => t.name === 'run'))
        if (!first) return { content: 'done', calls: [] }
        first = false
        return {
          content: '',
          calls: Object.entries(changes).map(([path, text], i) => ({
            name: 'edit',
            id: String(i),
            arguments: JSON.stringify({ path, old: task.files[path], new: text }),
          })),
        }
      },
    },
    true,
  )
}

test('rename-export checks every use and preserves unrelated names, even in a modified module', async () => {
  const task = refactor[0]!
  assert.equal(task.name, 'rename-export')
  const edits: Record<string, string> = {}
  for (const [path, text] of Object.entries(task.files)) {
    if (path === 'calendar.ts') continue
    edits[path] =
      path === 'report.ts'
        ? text.replace('inventory.available', 'inventory.sellableUnits')
        : text.replaceAll('available', 'sellableUnits')
  }
  const ok = await submit(task, edits)
  assert(ok.passed, JSON.stringify(ok))
  assert.equal(ok.toolErrors, 0)
  assert.equal(ok.toolCalls, 5)
  const altered = await submit(task, {
    ...edits,
    'inventory.ts': edits['inventory.ts']!.replace(' - ', ' + '),
  })
  assert(!altered.passed)
  assert.match(altered.diagnostic!, /inventory.ts/)
  const unrelated = await submit(task, {
    ...edits,
    'report.ts': edits['report.ts']!.replaceAll('available', 'sellableUnits'),
  })
  assert(!unrelated.passed)
})

test('refactor budgets cap HTTP attempts and total tokens across cases and repeats', async () => {
  const task = refactor[0]!
  let sent = 0
  const run = (maxRequests: number, maxTokens: number) =>
    runSuite(
      [task, task],
      { repeat: 2, maxRequests, maxTokens },
      (transport) => ({
        async complete() {
          await transport('http://fixture.invalid')
          await transport('http://fixture.invalid')
          return {
            content: 'unfinished',
            calls: [],
            usage: { input: 19000, output: 1000, cached: 300 },
          }
        },
      }),
      () => {},
      async () => {
        sent++
        return new Response('ok')
      },
    )
  const requests = await run(3, 100000)
  assert.equal(requests.total, 4)
  assert.equal(requests.attempted, 2)
  assert.equal(requests.requests, 3)
  assert.equal(sent, 3)
  assert.equal(requests.stopped, 'requests')
  const tokens = await run(8, 20000)
  assert.equal(tokens.attempted, 1)
  assert.equal(tokens.tokens, 20000)
  assert.equal(tokens.requests, 2)
  assert.equal(sent, 5)
  assert.equal(tokens.stopped, 'tokens')
})

test('migrate-delivery checks argument provenance, explicit zero and an unrelated send in the same file', async () => {
  const task = refactor[1]!
  assert.equal(task.name, 'migrate-delivery')
  const correct = {
    'transport.ts': `export type Delivery = {
  readonly payload: string
  readonly channel: string
  readonly retries?: number
}
export interface Transport { send(request: Delivery): Promise<string> }
`,
    'index.ts': "export type { Transport, Delivery } from './transport'\n",
    'notify.ts': task.files['notify.ts']!.replace(
      'send(topic, body)',
      'send({ payload: body, channel: topic })',
    ),
    'retry.ts': task.files['retry.ts']!.replace(
      'send(topic, body, count)',
      'send({ channel: topic, payload: body, retries: count })',
    ),
    'audit.ts': task.files['audit.ts']!.replace(
      'send(topic, body, 0)',
      'send({ channel: topic, payload: body, retries: 0, })',
    ),
  }
  const result = await submit(task, correct)
  assert(result.passed, JSON.stringify(result))
  for (const mistake of [
    {
      'notify.ts': correct['notify.ts'].replace(
        'payload: body, channel: topic',
        'payload: topic, channel: body',
      ),
    },
    { 'retry.ts': correct['retry.ts'].replace('retries: count', 'retries: 5') },
    { 'audit.ts': correct['audit.ts'].replace('retries: 0,', '') },
    { 'audit.ts': correct['audit.ts'].replace('log.send(topic, body)', 'log.send(body, topic)') },
  ]) {
    const bad = await submit(task, { ...correct, ...mistake })
    assert.equal(bad.status, 'assertions')
    assert.match(bad.diagnostic!, /\.ts/)
  }
})

test('semantic rename plus an explicit public export migration passes the independent grader', async () => {
  const task = refactor[0]!
  const first = { path: 'inventory.ts', line: 2, column: 17, query: 'sellableUnits' }
  let n = 0
  const result = await runCase(
    task,
    {
      async complete({ messages }) {
        const call = (name: string, args: object) => ({
          name,
          id: String(n++),
          arguments: JSON.stringify(args),
        })
        const last = messages.at(-1)!.content
        if (n === 0)
          return {
            content: '',
            calls: [
              call('code', { op: 'impact', path: first.path }),
              call('code', { op: 'rename', ...first }),
            ],
          }
        if (n === 2) {
          assert(messages.some((m) => m.role === 'tool' && m.content.includes('cart.ts')))
          const version = /version ([a-f0-9]{16})/.exec(last)?.[1]
          assert(version, last)
          return { content: '', calls: [call('rename', { ...first, version })] }
        }
        if (n === 3 && last.includes('TS2305'))
          return {
            content: '',
            calls: [
              call('edit', {
                path: 'index.ts',
                old: 'sellableUnits as available',
                new: 'sellableUnits',
              }),
              call('edit', {
                path: 'cart.ts',
                old: task.files['cart.ts'],
                new: task.files['cart.ts']!.replaceAll('available', 'sellableUnits'),
              }),
            ],
          }
        return { content: 'done', calls: [] }
      },
    },
    true,
  )
  assert.ok(result.passed, JSON.stringify(result))
  assert.equal(result.changes.length, 5)
  assert.deepEqual(result.codeOps.slice(0, 2).sort(), ['impact', 'rename'])
})

test('suite stops before dispatch if context will not fit and records a provider overrun before any edits', async () => {
  let invoked = 0
  const task = refactor[0]!
  const run = (maxTokens: number) =>
    runSuite(
      [task, task],
      { maxTokens },
      () => ({
        async complete({ maxTokens }) {
          invoked++
          assert(maxTokens < 5000)
          return {
            content: '',
            calls: [
              {
                name: 'edit',
                id: 'tool',
                arguments: JSON.stringify({
                  path: 'index.ts',
                  old: task.files['index.ts'],
                  new: 'export {}',
                }),
              },
            ],
            usage: { input: 4999, output: 2, cached: 3 },
          }
        },
      }),
      () => {},
    )
  const blocked = await run(1)
  assert.equal(invoked, 0)
  assert.equal(blocked.stopped, 'tokens')
  const over = await run(5000)
  assert.equal(invoked, 1)
  assert.equal(over.tokens, 5001)
  assert.equal(over.stopped, 'tokens')
  assert.equal(over.toolCalls, 0)
  assert.equal(over.changedFiles, 0)
  await assert.rejects(run(-1), /max-tokens/)
})

test('fixture isolation blocks host reads, new files and unavailable tools while counting failures', async () => {
  let step = 0
  const trial = await runCase(refactor[0]!, {
    async complete({ messages, tools }) {
      assert(!tools.some((t) => ['run', 'shell', 'exec', 'command'].includes(t.name)))
      if (step++ === 0)
        return {
          content: '',
          calls: [
            { name: 'read', id: '1', arguments: JSON.stringify({ path: '../package.json' }) },
            {
              name: 'write',
              id: '2',
              arguments: JSON.stringify({ path: 'generated.ts', content: 'export {}' }),
            },
            { name: 'unavailable', id: '3', arguments: '{}' },
          ],
        }
      assert(!messages.some((m) => m.content.includes(process.cwd())))
      assert.doesNotMatch(JSON.stringify(messages), /held-out|aicode-harness|hiddenRename/)
      return { content: 'claimed success', calls: [] }
    },
  })
  assert.equal(trial.status, 'assertions', trial.error)
  assert.equal(trial.toolCalls, 3)
  assert.equal(trial.toolErrors, 3)
  assert.deepEqual(trial.changes, [])
})

test('async-directory requires the complete call chain and preserves the synchronous cache and fallback', async () => {
  const task = refactor[2]!
  assert.equal(task.name, 'async-directory')
  const changed: Record<string, string> = {
    'directory.ts': task.files['directory.ts']!.replace(
      'Account | undefined',
      'Promise<Account | null>',
    ),
  }
  for (const [file, call] of Object.entries({
    'owner.ts': 'dir.lookup',
    'policy.ts': 'owner',
    'route.ts': 'canEdit',
    'summary.ts': 'resolveOwner',
  })) {
    changed[file] = task.files[file]!.replace('export function', 'export async function').replace(
      '= ' + call + '(',
      '= await ' + call + '(',
    )
  }
  const ok = await submit(task, changed)
  assert(ok.passed, JSON.stringify(ok))
  for (const [file, wrong] of Object.entries({
    'owner.ts': changed['owner.ts']!.replace('??', '||'),
    'policy.ts': changed['policy.ts']!.replace('&&', '||'),
    'route.ts': changed['route.ts']!.replace('await ', ''),
    'summary.ts': changed['summary.ts']!.replace('cache.lookup', 'await cache.lookup'),
  })) {
    const failed = await submit(task, { ...changed, [file]: wrong })
    assert(!failed.passed, file)
  }
})
