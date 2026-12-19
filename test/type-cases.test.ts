import assert from 'node:assert/strict'
import { mkdtempDisposable, readdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createHarness, type HarnessOptions } from '../src/index.ts'

const call = (name: string, args: object) => ({ name, id: name, arguments: JSON.stringify(args) })
const initial = 'export type Box<T> = { value: unknown }'
const setup = "import type { Box } from './api'"
const cases = [
  { name: 'readonly', actual: 'Box<1>', expected: '{ readonly value: 1 }' },
  { name: 'union', actual: 'Box<1 | 2>', expected: '{ readonly value: 1 | 2 }' },
]
const register = call('type_cases', { setup, cases })
const edit = (old: string, value: string) => call('edit', { path: 'api.ts', old, new: value })
const fix = edit('value: unknown', 'readonly value: T')
async function fixture(options: Partial<HarnessOptions> = {}) {
  const dir = await mkdtempDisposable(join(tmpdir(), 'aicode-cases-'))
  await writeFile(join(dir.path, 'api.ts'), initial)
  await writeFile(
    join(dir.path, 'test.ts'),
    "import type { Box } from './api'\nconst b: Box<string> = {value:'ok'}",
  )
  const ctx = await createHarness({
    root: dir.path,
    write: true,
    testFirst: true,
    model: {
      async complete() {
        throw Error('no model')
      },
    },
    ...options,
  })
  const signal = new AbortController().signal
  const run = async (input: ReturnType<typeof call>, scope = signal) =>
    (await ctx.tools.batch([input], scope))[0]!
  return {
    ctx,
    signal,
    run,
    root: dir.path,
    blocked: () => ctx.bail('agent/block', signal),
    async [Symbol.asyncDispose]() {
      await ctx.fiber.dispose()
      await dir[Symbol.asyncDispose]()
    },
  }
}

test('test-first is opt-in, validates before a file approval, and leaves non-code edits alone', async () => {
  await using off = await fixture({ testFirst: false, checkCode: true })
  assert.ok(!off.ctx.tools.specs().some((t) => t.name === 'type_cases'))
  assert.equal((await off.run(fix)).ok, true)
  let approvals = 0
  await using app = await fixture({
    async approveFile() {
      approvals++
      return true
    },
  })
  const denied = await app.run(fix)
  assert.equal(denied.ok, false)
  assert.match(denied.content, /type_cases/)
  assert.equal(approvals, 0)
  assert.equal((await app.run(call('write', { path: 'notes.md', content: 'ok' }))).ok, true)
  assert.equal(approvals, 1)
})

test('named cases detect a regression, recheck a batch once and retain a separate public contract', async () => {
  await using app = await fixture({ contracts: ['test.ts'] })
  const events: unknown[] = []
  app.ctx.on('code/cases', (result, signal) => {
    assert.equal(signal, app.signal)
    events.push(result)
  })
  const baseline = await app.run(register)
  assert.ok(baseline.ok, baseline.content)
  assert.match(baseline.content, /0\/2.*readonly.*actual:.*expected:/s)
  await app.run(call('code', { op: 'probe', source: 'type Success = 1' }))
  assert.match(app.blocked() ?? '', /type cases/i)
  const [one, two] = await app.ctx.tools.batch([fix, edit('readonly', 'readonly ')], app.signal)
  assert.ok(one?.ok && two?.ok)
  assert.match(two.content, /2\/2/)
  assert.equal(app.blocked(), undefined)
  assert.deepEqual(events, [
    { phase: 'baseline', passed: 0, total: 2, failed: ['readonly', 'union'] },
    { phase: 'recheck', passed: 2, total: 2, failed: [] },
  ])
  const regression = await app.run(edit('value: T', 'value: 1'))
  assert.match(regression.content, /test\.ts.*TS2322/)
  assert.match(app.blocked() ?? '', /test\.ts/)
  assert.deepEqual(events.at(-1), { phase: 'recheck', passed: 1, total: 2, failed: ['union'] })
  await app.run(edit('value: 1', 'value: T'))
  assert.equal(app.blocked(), undefined)
  assert.deepEqual((await readdir(app.root)).sort(), ['api.ts', 'test.ts'])
})

test('invalid, duplicate, disconnected, suppressed and injected assertions never unlock an edit', async () => {
  await using app = await fixture()
  const one = cases[0]!
  for (const args of [
    { setup, cases: [] },
    { setup, cases: [one, one] },
    { setup: 'type Box<T>=T', cases },
    { setup: setup + '\nthrow Error()', cases },
    { setup: '// @ts-nocheck\n' + setup, cases },
    { setup, cases: [{ ...one, actual: '1' }] },
    { setup, cases: [{ ...one, actual: 'Box<' }] },
    { setup, cases: [{ ...one, expected: one.actual }] },
    {
      setup,
      cases: [{ ...one, actual: 'Box<1>, unknown>>; type Z = AICodeExpect<AICodeEqual<1' }],
    },
  ]) {
    const r = await app.run(call('type_cases', args))
    assert.equal(r.ok, false, JSON.stringify(args))
  }
  assert.equal((await app.run(fix)).ok, false)
})

test('an explicit revision keeps the requirement names and cannot replace a failing user contract', async () => {
  await using app = await fixture({ contracts: ['test.ts'] })
  await app.run(register)
  await app.run(edit('value: unknown', 'value: 1'))
  const revised = cases.map((c) => ({ ...c, expected: '{value:1}' }))
  const reason = 'The model originally inferred the wrong requirement.'
  for (const args of [
    { setup, cases: revised },
    { setup, cases: revised.slice(0, 1), reason },
  ]) {
    assert.equal((await app.run(call('type_cases', args))).ok, false)
  }
  const result = await app.run(call('type_cases', { setup, cases: revised, reason }))
  assert.ok(result.ok, result.content)
  assert.match(result.content, /2\/2/)
  assert.match(app.blocked() ?? '', /test\.ts/)
})

test('a missing public module may be specified before it exists and does not weaken permissions', async () => {
  await using app = await fixture()
  const baseline = await app.run(
    call('type_cases', { setup: setup.replace('./api', './new'), cases }),
  )
  assert.ok(baseline.ok, baseline.content)
  assert.match(baseline.content, /TS2307/)
  const result = await app.run(
    call('write', { path: 'new.ts', content: 'export type Box<T>={readonly value:T}' }),
  )
  assert.match(result.content, /2\/2/)
  assert.equal((await app.run(fix, new AbortController().signal)).ok, false)
  app.ctx.emit('agent/finish', app.signal, true)
  assert.equal((await app.run(fix)).ok, false)
  await using off = await fixture({ write: false })
  assert.ok((await off.run(register)).ok)
  assert.equal((await off.run(fix)).ok, false)
})

test('case feedback identifies the failing input after an edit and helps correct invalid revisions', async () => {
  await using app = await fixture()
  await writeFile(join(app.root, 'test.ts'), 'export {}')
  await app.run(register)
  const result = await app.run(edit('value: unknown', 'readonly value: 1'))
  assert.match(result.content, /1\/2.*union.*Box<1 \| 2>.*actual:.*expected:/s)
  assert.doesNotMatch(result.content, /does not satisfy the constraint 'true'/)
  const reason = 'Clarify the expected union'
  const dropped = await app.run(call('type_cases', { setup, cases: [cases[0]], reason }))
  assert.equal(dropped.ok, false)
  assert.match(dropped.content, /missing.*union/i)
  assert.match(app.blocked() ?? '', /1\/2.*union/s)
})

test('a real agent cannot finalize with broken cases and repairs inside its original model budget', async () => {
  let n = 0
  await using app = await fixture({
    steps: 5,
    model: {
      async complete({ tools, messages }) {
        if (n === 0) assert.ok(tools.some((t) => t.name === 'type_cases'))
        const reply = (...calls: ReturnType<typeof call>[]) => ({ content: '', calls })
        switch (++n) {
          case 1:
            return reply(register)
          case 2:
            return reply(edit('value: unknown', 'value: T'))
          case 3:
            return { content: 'premature', calls: [] }
          case 4:
            assert.match(messages.at(-1)!.content, /Repair/)
            return reply(edit('value: T', 'readonly value: T'))
          default:
            return { content: 'done', calls: [] }
        }
      },
    },
  })
  const result = await app.ctx.agent.run('Add readonly generic box', { session: 'cases' })
  assert.equal(result.steps, 5)
  assert.equal(result.answer, 'done')
})

test('checking a deep dependency does not lose the entry point or the last probe in a large index', async () => {
  await using app = await fixture()
  await Promise.all(
    Array.from({ length: 260 }, (_, i) => writeFile(join(app.root, 'a' + i + '.ts'), 'export {}')),
  )
  await writeFile(join(app.root, 'z.ts'), "export type {Box} from './api'")
  await writeFile(join(app.root, 'z2.ts'), "export type {Box} from './api'")
  await app.run(call('type_cases', { setup: setup.replace('./api', './z'), cases }))
  await app.run(
    call('code', {
      op: 'probe',
      source:
        "import type { Box } from './z2'\ntype Test=AICodeExpect<AICodeEqual<Box<2>, {readonly value:2}>>",
    }),
  )
  const report = await app.run(fix)
  assert.match(report.content, /2\/2/)
  assert.match(report.content, /probe recheck passed/i)
  assert.equal(app.blocked(), undefined)
})

test('a command that changes source invalidates previously passing cases even if it exits with failure', async () => {
  const argv = [
    process.execPath,
    '-e',
    'require("node:fs").writeFileSync("api.ts","export type Box<T> = never");process.exitCode=1',
  ]
  await using app = await fixture({ allow: [argv], learn: false })
  await app.run(register)
  await app.run(fix)
  assert.equal(app.blocked(), undefined)
  const result = await app.run(call('run', { program: argv[0], args: argv.slice(1) }))
  assert.equal(result.ok, false)
  assert.match(app.blocked() ?? '', /0\/2/)
})

test('case setup errors fail the whole suite, while aliases can use generic public types', async () => {
  await using app = await fixture()
  const alias = {
    setup: setup + '\ntype Example=Box<2>',
    cases: [{ name: 'alias', actual: 'Example', expected: '{value:unknown}' }],
  }
  assert.match((await app.run(call('type_cases', alias))).content, /1\/1/)
  const report = await app.run(
    call('type_cases', {
      ...alias,
      setup: alias.setup + '\ntype Broken=Missing',
      reason: 'check a new import',
    }),
  )
  assert.match(report.content, /0\/1.*setup TS2304/s)
  assert.match(app.blocked() ?? '', /TS2304/)
})

test('expected types cannot restate the API through aliases, namespace members or re-exports', async () => {
  await using app = await fixture()
  await writeFile(join(app.root, 'barrel.ts'), "export type { Box as Public } from './api'")
  const imports = [
    setup,
    "import type { Box as Again } from './api'",
    "import type { Public } from './barrel'",
    "import type * as API from './api'",
    'type Subject<T> = API.Box<T>',
    'type Copy = Subject<1>',
  ].join('\n')
  for (const expected of [
    '(Box<1>)',
    'Copy',
    'Again<1>',
    'API.Box<1>',
    'Public<1>',
    "import('./api').Box<1>",
    'Pick<Box<1>, "value">',
  ]) {
    const result = await app.run(
      call('type_cases', {
        setup: imports,
        cases: [{ name: 'value', actual: 'Subject<1>', expected }],
      }),
    )
    assert.equal(result.ok, false, expected + ' ' + result.content)
    assert.match(result.content, /independent expected/)
  }
  assert.equal((await app.run(fix)).ok, false)
})

test('independent expected aliases may share public inputs with the API under test', async () => {
  await using app = await fixture()
  await writeFile(
    join(app.root, 'api.ts'),
    [
      'export interface Input { id: number }',
      'export type Box<T> = { value: T }',
      'export declare function wrap(v: Input): Box<Input>',
    ].join('\n'),
  )
  const result = await app.run(
    call('type_cases', {
      setup: [
        "import type { Input, Box } from './api'",
        "import type * as API from './api'",
        'type Shared = API.Input',
        'type Subject<T> = API.Box<T>',
        'type Shape<T> = { value: T }',
      ].join('\n'),
      cases: [
        { name: 'alias', actual: 'Subject<Shared>', expected: 'Shape<Input>' },
        { name: 'property', actual: 'Box<Input>["value"]', expected: 'API.Input' },
        { name: 'function', actual: 'ReturnType<typeof API.wrap>', expected: 'Box<Input>' },
      ],
    }),
  )
  assert.match(result.content, /3\/3/)
})

test('a public alias edited to depend on the API invalidates previously passing cases', async () => {
  await using app = await fixture()
  await writeFile(join(app.root, 'api.ts'), initial + '\nexport type Shape = { value: unknown }')
  const result = await app.run(
    call('type_cases', {
      setup: "import type { Box, Shape } from './api'",
      cases: [{ name: 'shape', actual: 'Box<1>', expected: 'Shape' }],
    }),
  )
  assert.match(result.content, /1\/1/)
  const original = 'Shape = { value: unknown }'
  const large = original + ' | never'.repeat(2100)
  await app.run(edit(original, large))
  assert.match(app.blocked() ?? '', /Simplify the aliases/)
  const changed = await app.run(edit(large, 'Shape = Box<1>'))
  assert.match(changed.content, /0\/1.*independent expected/s)
  assert.match(app.blocked() ?? '', /independent expected/)
})

test('indexed namespace members compare the exported symbol rather than the whole namespace', async () => {
  await using app = await fixture()
  await writeFile(
    join(app.root, 'api.ts'),
    'export declare function run(): 1\nexport declare function other(): 1',
  )
  const setup = "import type * as API from './api'\ntype Functions = typeof API"
  const check = (actual: string, expected: string) =>
    app.run(call('type_cases', { setup, cases: [{ name: 'fn', actual, expected }] }))
  const indexed = 'ReturnType<Functions["run"]>'
  const direct = 'ReturnType<typeof API.run>'
  assert.equal((await check(direct, indexed)).ok, false)
  assert.equal((await check(indexed, direct)).ok, false)
  assert.match((await check(indexed, 'ReturnType<Functions["other"]>')).content, /1\/1/)
})
