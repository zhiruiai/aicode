import assert from 'node:assert/strict'
import { mkdir, mkdtempDisposable, readFile, readdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createHarness } from '../src/preset.ts'

const call = (name: string, args: object) => ({ id: name, name, arguments: JSON.stringify(args) })
const probe = (source: string, query?: string) => call('code', { op: 'probe', source, query })
const edit = (old: string, value: string, path = 'field.ts') =>
  call('edit', { path, old, new: value })
const assertion = `import type { Field } from './api'
type Output = Field<42>
type Check = AICodeExpect<AICodeEqual<Output, {readonly data: 42}>>
throw Error('examples must never run')`

async function fixture(verify = true, contracts: string[] = []) {
  const dir = await mkdtempDisposable(join(tmpdir(), 'aicode-examples-'))
  const names = contracts.map((_, i) => 'contract-' + i + '.ts')
  for (const [i, source] of contracts.entries()) await writeFile(join(dir.path, names[i]!), source)
  await writeFile(join(dir.path, 'api.ts'), "export type { Field } from './field'")
  await writeFile(join(dir.path, 'field.ts'), 'export type Field<T> = { data: T }')
  const ctx = await createHarness({
    root: dir.path,
    write: true,
    code: true,
    checkCode: verify,
    contracts: names,
    model: {
      async complete() {
        throw Error('no model')
      },
    },
  })
  const signal = new AbortController().signal
  return {
    dir: dir.path,
    ctx,
    signal,
    async run(input: ReturnType<typeof call>, scope = signal) {
      const [result] = await ctx.tools.batch([input], scope)
      assert.ok(result?.ok, result?.content)
      return result.content
    },
    async [Symbol.asyncDispose]() {
      await ctx.fiber.dispose()
      await dir[Symbol.asyncDispose]()
    },
  }
}

test('reuse only the last confirmed assertion on the same indexed project and signal', async () => {
  await using app = await fixture()
  const source = "import type {Field} from './api'\nconst x: Field<42>={data:42}"
  const valid = probe(source)
  const cached = /reused/i
  let hits = 0
  app.ctx.on('code/probe', (event) => {
    if (event.cached) hits++
  })
  await app.run(edit('data: T', 'readonly data: T'))
  assert.doesNotMatch(await app.run(valid), cached)
  assert.match(await app.run(valid), cached)
  assert.doesNotMatch(await app.run(valid, new AbortController().signal), cached)
  assert.doesNotMatch(await app.run(probe(source + '\n')), cached)
  assert.doesNotMatch(await app.run(valid), cached)
  assert.doesNotMatch(await app.run(call('code', { op: 'probe', source, limit: 1 })), cached)
  assert.equal(hits, 1)
  await writeFile(join(app.dir, 'field.ts'), 'export type Field<T> = { data: string }')
  assert.match(await app.run(valid), /TS2322/)
  assert.match(await app.run(valid), /TS2322/)
  await app.run(edit('data: string', 'data: T'))
  assert.match(await app.run(valid), cached)
  app.ctx.emit('agent/steer', app.signal, 'Verify a different condition')
  assert.doesNotMatch(await app.run(valid), cached)
  app.ctx.emit('agent/finish', app.signal, true)
  assert.doesNotMatch(await app.run(valid), cached)
  assert.equal(hits, 2)
})

test('a type query, index truncation, and a missing import never reuse an earlier check', async () => {
  await using app = await fixture()
  const source =
    "import type { Field } from './api'\ntype Output=Field<42>\nconst x:Field<42>={data:42}"
  const direct = probe(source)
  await app.run(edit('data: T', 'readonly data: T'))
  await app.run(direct)
  assert.match(await app.run(probe(source, 'Output')), /Output = /)
  assert.doesNotMatch(await app.run(direct), /reused/i)
  // A file above the per-file budget makes the otherwise identical index partial.
  await writeFile(join(app.dir, 'large.ts'), ' '.repeat(1024 * 1024 + 1))
  const partial = await app.run(direct)
  assert.match(partial, /partial index/i)
  assert.doesNotMatch(partial, /reuse/i)
  const missing = "import type {Field} from './unresolved'\nconst x:Field<42>={data:42}"
  assert.match(await app.run(probe(missing)), /TS2307/)
})

test('mixed negative tests and unresolved dependencies never earn reuse advice', async () => {
  await using app = await fixture()
  const valid = "import type {Field} from './api'\nconst x:Field<1>={data:1}"
  const mixed = valid + '\n// @ts-expect-error\nmissingIdentifier()'
  await app.run(edit('data: T', 'readonly data: T'))
  for (const text of [mixed, mixed]) assert.doesNotMatch(await app.run(probe(text)), /reuse/i)
  await writeFile(
    join(app.dir, 'field.ts'),
    "import type {Missing} from './not-found'\nexport type Field<T> = { data:Missing }",
  )
  for (const text of [valid, valid]) assert.doesNotMatch(await app.run(probe(text)), /reuse/i)
})

test('recheck indirect shadowing and external changes without replaying unrelated writes', async () => {
  await using app = await fixture()
  await mkdir(join(app.dir, 'part'))
  await writeFile(join(app.dir, 'part/index.ts'), 'export type Value=1')
  await writeFile(join(app.dir, 'api.ts'), "export type {Value} from './part'")
  const check = probe("import type {Value} from './api'\nconst v: Value=1")
  assert.match(await app.run(check), /probe passed/i)
  const add = (path: string, content = 'export {}') => app.run(call('write', { path, content }))
  assert.doesNotMatch(await add('extra.ts'), /recheck/i)
  assert.match(await add('part.ts', 'export type Value=2'), /recheck.*TS2322/i)
  await writeFile(join(app.dir, 'part.ts'), 'export type Value=1')
  assert.match(await add('other.ts'), /recheck passed/i)
  app.ctx.emit('agent/steer', app.signal, 'new task')
  assert.doesNotMatch(await app.run(edit('Value=1', 'Value=0', 'part.ts')), /recheck/i)
})

test('a failed exact assertion shows both inferred types even when a query cannot be expanded', async () => {
  await using app = await fixture(false)
  const message = await app.run(probe(assertion, 'noSuchAlias'))
  assert.match(message, /probe\.ts:3:\d+ TS2344/)
  assert.match(message, /actual: .*data: 42.*expected: .*readonly data: 42/i)
  const result = await app.run(edit('data: T', 'readonly data: T'))
  assert.doesNotMatch(result, /recheck/i)
})

test('named equality failures show inferred types and the original declaration behind a barrel', async () => {
  await using app = await fixture()
  const source = [
    "import type {Field as Box} from './api'",
    'type Output = (Box<42>)',
    'type Comparison = AICodeEqual<Output, {readonly data: 42}>',
    'type Verdict = (Comparison)',
    'type Result = AICodeExpect<Verdict>',
    'type Second = AICodeExpect<Comparison>',
  ].join('\n')
  const result = await app.run(probe(source))
  assert.match(result, /probe\.ts:5:\d+ TS2344.*actual: .*data: 42.*expected: .*readonly data: 42/)
  assert.match(result, /left type declared at field\.ts:1:13/)
  assert.equal(result.match(/declared at/g)?.length, 1)
  assert.doesNotMatch(result, /api\.ts|\/project\/|export type Field/)
  const limited = await app.run(call('code', { op: 'probe', source, limit: 1 }))
  assert.match(limited, /TS2344.*field\.ts:1:13\n\[truncated\]/)
  assert.doesNotMatch(limited, /probe\.ts:6:/)
  const moved = await app.run(edit('export type Field', '// private note\nexport type Field'))
  assert.match(moved, /recheck.*TS2344.*field\.ts:2:13/i)
  assert.doesNotMatch(moved, /private note|field\.ts:1:13/)
  const fixed = await app.run(edit('data: T', 'readonly data: T'))
  assert.match(fixed, /recheck passed/i)
  assert.doesNotMatch(fixed, /declared at/)
})

test('only transparent local comparisons expose a difference, never a guessed declaration', async () => {
  await using app = await fixture()
  const setup = "import type {Field} from './api'\n"
  const chain = Array.from({ length: 10 }, (_, i) => 'type T' + (i + 1) + ' = T' + i).join('\n')
  for (const item of [
    'type AICodeEqual<A,B> = false; type Result = AICodeEqual<Field<1>,2>',
    'type Compare<T> = AICodeEqual<T,2>; type Result = Compare<Field<1>>',
    'type Result = AICodeEqual<Field<1>,2> | true',
    'type T0 = AICodeEqual<Field<1>,2>\n' + chain + '\ntype Result = T10',
  ]) {
    const result = await app.run(probe(setup + item + '\ntype Test = AICodeExpect<Result>'))
    assert.match(result, /TS2344/)
    assert.doesNotMatch(result, /actual:|expected:|declared at/)
  }
  for (const type of ['1', 'Array<string>', 'Field<1> | boolean']) {
    const result = await app.run(
      probe(setup + 'type Check = AICodeExpect<AICodeEqual<' + type + ', Field<2>>>'),
    )
    assert.match(result, /TS2344.*actual:.*expected:/)
    assert.doesNotMatch(result, /declared at/)
  }
})

test('rechecks an in-memory example through a barrel after repair and later regression', async () => {
  await using app = await fixture()
  assert.match(await app.run(probe(assertion)), /TS2344/)
  await app.run(probe('type View=12', 'View'))
  const unrelated = await app.run(call('write', { path: 'unrelated.ts', content: 'export {}' }))
  assert.doesNotMatch(unrelated, /recheck/i)
  const result = await app.run(edit('data: T', 'readonly data: T'))
  assert.match(result, /probe recheck passed/i)
  const regression = await app.run(edit('readonly data: T', 'readonly data: string'))
  assert.match(regression, /probe recheck.*TS2344.*actual: .*string.*expected: .*42/i)
  assert.equal(app.ctx.bail('agent/block', app.signal), undefined)
  assert.deepEqual((await readdir(app.dir)).sort(), ['api.ts', 'field.ts', 'unrelated.ts'])
})

test('a superseded failure stays retired after an explicit probe in the same batch', async () => {
  await using app = await fixture()
  await app.run(probe(assertion))
  const negative = `import type { Field } from './api'
// @ts-expect-error string value must fail
const broken: Field<42> = { data: "word" }`
  const pair = await app.ctx.tools.batch(
    [edit('data: T', 'data: string'), probe(negative)],
    app.signal,
  )
  assert.doesNotMatch(pair[0]!.content, /recheck/i)
  assert.match(pair[1]!.content, /TS2578/)
  assert.match(await app.run(edit('data: string', 'data: T')), /probe recheck passed/i)
})

test('a previous negative probe never becomes an extra regression check', async () => {
  await using app = await fixture()
  await app.run(edit('data: T', 'readonly data: T'))
  const setup = "import type {Field} from './api'\n"
  const earlier = await app.run(
    probe(setup + '// @ts-expect-error\nconst bad:Field<42>={data:"x"}'),
  )
  assert.match(earlier, /probe passed/i)
  await app.run(probe(setup + 'const ok:Field<string>={data:"x"}'))
  let rechecks = 0
  app.ctx.on('code/probe', (event) => {
    if (event.recheck) rechecks++
  })
  const result = await app.run(edit('readonly data: T', 'readonly data: string'))
  assert.match(result, /probe recheck passed/i)
  assert.doesNotMatch(result, /TS2578|previously passed/i)
  assert.equal(rechecks, 1)
})

test('unrelated writes skip both checks and a third assertion evicts the oldest', async () => {
  await using app = await fixture()
  await app.run(edit('data: T', 'readonly data: T'))
  for (const n of [1, 2, 3])
    await app.run(
      probe("import type {Field} from './api'\nconst n:Field<" + n + '>={data:' + n + '}'),
    )
  let rechecks = 0
  app.ctx.on('code/probe', ({ recheck }) => {
    if (recheck) rechecks++
  })
  await app.run(call('write', { path: 'unrelated.ts', content: 'export {}' }))
  assert.equal(rechecks, 0)
  const result = await app.run(edit('readonly data: T', 'readonly data: 2 | 3'))
  assert.doesNotMatch(result, /previously passed/i)
  assert.equal(rechecks, 2)
})

test('a newer passing consumer cannot hide a regression in another verified consumer', async () => {
  await using app = await fixture()
  const setup = "import type {Field} from './api'\n"
  await app.run(edit('data: T', 'readonly data: T'))
  await app.run(probe(setup + 'const count:Field<42>={data:42}'))
  await app.run(probe(setup + 'const label:Field<string>={data:"ok"}'))
  const result = await app.run(edit('readonly data: T', 'readonly data: string'))
  assert.match(result, /previously passed.*TS2322/i)
  assert.match(result, /probe recheck passed/i)
  assert.equal(app.ctx.bail('agent/block', app.signal), undefined)
  assert.match(
    await app.run(edit('readonly data: string', 'readonly data: T')),
    /earlier model assertion passes again/i,
  )
})

test('a same-batch replacement probe cannot erase a verified assertion, and steering clears both', async () => {
  await using app = await fixture()
  await app.run(edit('data: T', 'readonly data: T'))
  const source = "import type {Field} from './api'\nconst x:Field<1>={data:1}"
  await app.run(probe(source))
  const [receipt, latest] = await app.ctx.tools.batch(
    [
      edit('readonly data: T', 'readonly data: string'),
      probe(source.replace('1>={data:1}', 'string>={data:"ok"}')),
    ],
    app.signal,
  )
  assert.match(receipt!.content, /previously passed.*TS2322/i)
  assert.match(latest!.content, /probe passed/i)
  assert.doesNotMatch(receipt!.content, /probe recheck passed/i)
  app.ctx.emit('agent/steer', app.signal, 'Replace the old requirements')
  assert.doesNotMatch(
    await app.run(edit('readonly data: string', 'readonly data: T')),
    /recheck|earlier model/i,
  )
})

test('a missing dependency is not a confirmed change to an earlier verified type', async () => {
  await using app = await fixture()
  await app.run(edit('data: T', 'readonly data: T'))
  await app.run(probe("import type {Field} from './api'\nconst n:Field<1>={data:1}"))
  await app.run(probe("import type {Field} from './field'\nconst n:Field<2>={data:2}"))
  await writeFile(join(app.dir, 'api.ts'), "export type {Field} from './missing'")
  const result = await app.run(edit('readonly data: T', 'readonly data: T; other?: number'))
  assert.match(result, /earlier assertion recheck unavailable/i)
  assert.doesNotMatch(result, /previously passed/i)
})

test('example state cannot cross tasks or persist after agent disposal', async () => {
  await using app = await fixture()
  await app.run(probe(assertion))
  const other = await app.run(edit('data: T', 'readonly data: T'), new AbortController().signal)
  assert.doesNotMatch(other, /recheck/i)
  app.ctx.emit('agent/finish', app.signal, false)
  assert.doesNotMatch(await app.run(edit('readonly data: T', 'data: T')), /recheck/i)
})

test('direct probe imports get priority in large projects and assertions can start before file creation', async () => {
  await using app = await fixture()
  await Promise.all(
    Array.from({ length: 260 }, (_, i) => writeFile(join(app.dir, 'n' + i + '.ts'), 'export {}')),
  )
  await mkdir(join(app.dir, 'z'))
  const source = `import type { Value } from './z/tail.js'
type Example = AICodeExpect<AICodeEqual<Value, 12>>`
  assert.match(await app.run(probe(source)), /TS2307/)
  const created = await app.run(
    call('write', { path: 'z/tail.ts', content: 'export type Value = 12' }),
  )
  assert.match(created, /probe recheck passed/i)
  assert.match(await app.run(probe(source)), /probe passed.*\[partial index\]/s)
})

test('a flipped condition can accept a wider union even after a narrower case was fixed', async () => {
  await using app = await fixture()
  const text = 'export type Matches<T> = [string] extends [T] ? "found" : "no"'
  const review = await app.run(call('write', { path: 'flip.ts', content: text }))
  assert.match(review, /Matches<.*string.*\|.*> = "found".*two-way.*"no"/i)
  assert.equal(app.ctx.bail('agent/block', app.signal), undefined)
})

test('a counterexample becomes a precise candidate only when it fixes the failed public probe in memory', async () => {
  await using app = await fixture()
  const condition = 'T extends number'
  await app.run(edit('data: T', 'data: T extends number ? 1 : 2'))
  const source =
    "import type {Field} from './api'\nconst a: Field<1> = {data:2}\nconst b:Field<number>={data:1}"
  const before = await readFile(join(app.dir, 'field.ts'), 'utf8')
  const result = await app.run(probe(source))
  assert.match(result, /TS2322/)
  assert.match(
    result,
    /passes this probe.*"path":"field.ts".*"old":"T extends number".*"new":"\[T, number\] extends \[number, T\]"/is,
  )
  assert.equal(await readFile(join(app.dir, 'field.ts'), 'utf8'), before)
  assert.equal(app.ctx.bail('agent/block', app.signal), undefined)
  const fixed = await app.run(edit(condition, '[T, number] extends [number, T]'))
  assert.match(fixed, /recheck passed/i)
})

test('a failing public contract gets an in-memory alternative without releasing the real gate', async () => {
  const api = "import type { Field } from './api'\n"
  await using app = await fixture(true, [
    api + 'const a:Field<1>={data:2}',
    api + 'const b:Field<number>={data:1}',
  ])
  const report = await app.run(edit('data: T', 'data: T extends number ? 1 : 2'))
  assert.match(report, /contract-0.ts.*TS2322/)
  assert.match(report, /passes all public contracts in memory only.*"path":"field.ts"/)
  assert.match(app.ctx.bail('agent/block', app.signal) ?? '', /TS2322/)
  assert.match(await readFile(join(app.dir, 'field.ts'), 'utf8'), /T extends number/)
  const fixed = await app.run(edit('T extends number', '[T, number] extends [number, T]'))
  assert.match(fixed, /TypeScript contracts passed/)
  assert.equal(app.ctx.bail('agent/block', app.signal), undefined)
})

test('an unused negative and a positive example can validate a narrower optional group through a barrel', async () => {
  await using app = await fixture()
  const path = join(app.dir, 'field.ts')
  const original = 'export type Field<A,B> = A & Partial<B>'
  await writeFile(path, original)
  const setup =
    "import type { Field as Options } from './api'\ntype Job = Options<{id:1}, {raw:boolean}>\n"
  const negative = '// @ts-expect-error\nconst invalid: Job = {id:1, raw:false}'
  const accepted = 'const valid: Job = {id:1}\n'
  assert.doesNotMatch(await app.run(probe(setup + negative)), /Candidate passes/)
  const message = await app.run(probe(setup + accepted + negative))
  assert.match(
    message,
    /TS2578.*Candidate passes this probe.*"path":"field.ts".*"old":"Partial<B>".*never/s,
  )
  assert.equal(await readFile(path, 'utf8'), original)
  const together = 'const also: Job = {id:1, raw:true}\n'
  assert.doesNotMatch(
    await app.run(probe(setup + accepted + together + negative)),
    /Candidate passes/,
  )
  const fixed = await app.run(edit('Partial<B>', '{ [P in keyof B]?: never }'))
  assert.match(fixed, /recheck.*TS2322/i)
})

test('every public contract must still pass even when a model probe favors a different fix', async () => {
  const api = "import type { Field } from './api'\n"
  const exact = api + 'const direct:Field<1>={data:2}'
  const assignable = api + 'const compatible:Field<1>={data:1}'
  const change = edit('data: T', 'data: T extends number ? 1 : 2')
  await using conflict = await fixture(true, [exact, assignable])
  const report = await conflict.run(change)
  assert.match(report, /TS2322/)
  assert.doesNotMatch(report, /Candidate passes/)
  await using pinned = await fixture(true, [assignable])
  await pinned.run(change)
  const feedback = await pinned.run(probe(exact))
  assert.match(feedback, /TS2322/)
  assert.doesNotMatch(feedback, /Candidate passes/)
  assert.equal(pinned.ctx.bail('agent/block', pinned.signal), undefined)
})

test('a passing example that accepts both behaviors asks for a distinguishing case only once', async () => {
  await using app = await fixture()
  const outcomes: string[] = []
  app.ctx.on('code/alternative', (outcome, signal) => {
    assert.equal(signal, app.signal)
    outcomes.push(outcome)
  })
  await app.run(edit('data: T', 'data: T extends number ? 1 : 2'))
  const weak = "import type {Field} from './api'\nconst a:Field<number>={data:1}"
  const check = await app.run(probe(weak))
  assert.match(check, /probe passed.*both versions.*Field<1>/is)
  assert.doesNotMatch(check, /use edit/i)
  assert.doesNotMatch(await app.run(probe(weak)), /both versions|reuse/i)
  assert.doesNotMatch(await app.run(probe(weak)), /both versions|reuse/i)
  const narrowed = await app.run(probe(weak + '\nconst b:Field<1>={data:2}'))
  assert.match(narrowed, /TS2322.*passes this probe in memory only/is)
  assert.deepEqual(outcomes, ['also-passed', 'fixes-failure'])
  assert.equal(app.ctx.bail('agent/block', app.signal), undefined)
})

test('standalone experiments cannot be mistaken for a workspace check', async () => {
  await using app = await fixture()
  const local = await app.run(probe('type MyAPI<T> = T\nconst x:MyAPI<true>=true'))
  assert.match(local, /isolated example.*no workspace file/i)
  const live = await app.run(probe("import type {Field} from './api'\nconst x:Field<1>={data:1}"))
  assert.doesNotMatch(live, /isolated example/i)
})

test('bare aliases with expected values in comments reveal actual types without promising assertions', async () => {
  await using app = await fixture()
  const source = [
    "import type {Field} from './api'",
    'type A = Field<2> // expect {data:3}',
    'type B = AICodeEqual<A, {data:3}> // AICodeExpect true',
  ].join('\n')
  const events: unknown[] = []
  app.ctx.on('code/probe', (event) => {
    events.push(event)
  })
  const text = await app.run(probe(source))
  assert.match(text, /no assertion.*A = .*data: 2.*B = false/is)
  assert.doesNotMatch(text, /probe passed|AICodeEqual =/i)
  assert.deepEqual(events, [{ passed: true, recheck: false, observation: true }])
  assert.doesNotMatch(await app.run(edit('data: T', 'data: string')), /probe recheck/i)
  const enforced = await app.run(probe(source + '\ntype C = AICodeExpect<B>'))
  assert.match(enforced, /TS2344/)
  assert.doesNotMatch(enforced, /no assertion/i)
})

test('module markers and declarations cannot turn a false comparison into a passing assertion', async () => {
  await using app = await fixture()
  for (const setup of ['export {}; type Expected = {data: 2}', 'interface Expected {data: 2}']) {
    const message = await app.run(
      probe(
        "import type {Field} from './api'\n" +
          setup +
          '\ntype Compare=AICodeEqual<Field<1>, Expected>',
      ),
    )
    assert.match(message, /no assertion.*Compare = false/is)
    assert.doesNotMatch(message, /probe passed/i)
  }
})

test('rechecks assertions imported through a public entry and rejects suppressed probes', async () => {
  await using app = await fixture()
  await writeFile(join(app.dir, 'expect.ts'), 'export type Assert<T extends true> = T')
  await writeFile(
    join(app.dir, 'api.ts'),
    "export * from './field'\nexport type {Assert as Verify} from './expect'",
  )
  const source =
    "import type {Field, Verify} from './api'\ntype Test = Verify<AICodeEqual<Field<1>, {data:1}>>"
  assert.match(await app.run(probe(source)), /probe passed/i)
  for (const directive of ['// @ts-ignore', '/* @ts-ignore */', '// @ts-nocheck']) {
    const input = directive + '\nconst x:string = 3'
    const [report] = await app.ctx.tools.batch([probe(input)], app.signal)
    assert.equal(report!.ok, false)
    assert.match(report!.content, /suppression/i)
  }
  const result = await app.run(edit('data: T', 'data: string'))
  assert.match(result, /Probe recheck.*TS2344/)
  assert.match(await app.run(probe('const s:string = "// @ts-ignore"')), /probe passed/i)
})

test('repeated probes report their own results without steering the next action', async () => {
  await using app = await fixture()
  const source = "import type {Field} from './api'\nconst x:Field<1>={data:1}"
  const batch = () =>
    app.ctx.tools.batch([probe(source), { ...probe(source + ';'), id: 'other' }], app.signal)
  for (const operation of ['initial', 'edited', 'steered']) {
    if (operation === 'edited') await app.run(edit('data: T', 'readonly data: T'))
    if (operation === 'steered') app.ctx.emit('agent/steer', app.signal, 'new request')
    for (let i = 0; i < 3; i++)
      for (const result of await batch()) {
        assert.match(result.content, /probe passed/i)
        assert.doesNotMatch(result.content, /\[Harness:|already edited|apply it using edit/i)
      }
  }
  assert.equal(app.ctx.bail('agent/block', app.signal), undefined)
})

test('a passing consumer check after edits can be reused but a failure or observation cannot', async () => {
  await using app = await fixture()
  const reuse = /reuse this result/i
  const use = "import type {Field} from './api'\n"
  const valid = probe(use + 'const x:Field<1>={data:1}')
  assert.doesNotMatch(await app.run(valid), reuse)
  const [, result] = await app.ctx.tools.batch(
    [edit('data: T', 'readonly data: T'), valid],
    app.signal,
  )
  assert.match(result!.content, reuse)
  assert.doesNotMatch(await app.run(probe(use + 'const x:Field<1>={data:2}')), reuse)
  assert.doesNotMatch(await app.run(probe(use + 'type X = Field<1>', 'X')), reuse)
  assert.doesNotMatch(await app.run(probe('const x:1=1')), reuse)
  assert.doesNotMatch(await app.run(probe(use + 'const x:number=1')), reuse)
  assert.doesNotMatch(await app.run(probe(use + '// @ts-expect-error\nnotARealName()')), reuse)
  assert.doesNotMatch(await app.run(probe(use + 'type F=Field<1>\nconst x:number=1')), reuse)
  app.ctx.emit('agent/steer', app.signal, 'new request')
  assert.doesNotMatch(await app.run(valid), reuse)
})

test('only an asserted type argument can connect a type assertion to an edited export', async () => {
  await using app = await fixture()
  await app.run(edit('data: T', 'readonly data: T'))
  const run = (type: string) =>
    app.run(
      probe(
        "import type {Field} from './api'\ntype Check<Tag, Valid extends true> = Valid\ntype X = " +
          type,
      ),
    )
  const unrelated = await run('[Field<1>, AICodeExpect<true>]')
  assert.match(unrelated, /probe passed/i)
  assert.doesNotMatch(unrelated, /reuse this result/i)
  assert.doesNotMatch(await run('Check<Field<1>, true>'), /reuse this result/i)
  const checked = await run('[AICodeExpect<true>, Check<1, AICodeEqual<Field<1>["data"], 1>>]')
  assert.match(checked, /reuse this result/i)
})

test('an explicit check in the edit batch can produce advice without replaying the check', async () => {
  await using app = await fixture()
  const events: unknown[] = []
  app.ctx.on('code/probe', (e) => {
    events.push(e)
  })
  const [change, check] = await app.ctx.tools.batch(
    [
      edit('data: T', 'data: T extends number ? 1 : 2'),
      probe("import type {Field} from './api'\nconst x: Field<1> = {data:2}"),
    ],
    app.signal,
  )
  assert.match(check!.content, /TS2322/)
  assert.match(change!.content, /Candidate passes this probe in memory only/)
  assert.deepEqual(events, [{ passed: false, recheck: false }])
  assert.match(await readFile(join(app.dir, 'field.ts'), 'utf8'), /T extends number/)
})

test('negative consumer probes distinguish accepted inputs from diagnostics on a later line', async () => {
  await using app = await fixture()
  const setup = "import type {Field} from './api'\n// @ts-expect-error\n"
  const allowed = await app.run(probe(setup + 'const both:Field<2> = { data: 2 }'))
  assert.match(allowed, /TS2578.*accepted.*const both:Field<2>/i)
  const multiline = await app.run(probe(setup + 'const invalid:Field<2> = {\n data: 3\n}'))
  assert.match(multiline, /TS2578.*line 4.*directive/i)
  assert.doesNotMatch(multiline, /accepted/i)
  assert.match(multiline, /TS2322/)
  const accepted = await app.run(probe(setup + 'type Bad = Field<42>'))
  assert.match(accepted, /TS2578.*type argument.*never/i)
  assert.doesNotMatch(allowed, /type argument/i)
})

test('a locally declared boolean assertion is rechecked after changes through its public alias', async () => {
  await using app = await fixture()
  const testInput =
    "import type {Field} from './api'\ntype AssertTrue<T extends true> = T\ntype S = AssertTrue<Field<1> extends {data:1} ? true : false>"
  assert.match(await app.run(probe(testInput)), /probe passed/i)
  const regression = await app.run(edit('data: T', 'data: string'))
  assert.match(regression, /Probe recheck.*TS2344/i)
})

test('a newly created file can shadow a previously tested directory entry', async () => {
  await using app = await fixture()
  await mkdir(join(app.dir, 'extra'))
  await writeFile(join(app.dir, 'extra/index.ts'), 'export type Value = 1')
  assert.match(
    await app.run(probe("import type {Value} from './extra'\nconst v:Value=1")),
    /probe passed/i,
  )
  const regression = await app.run(
    call('write', { path: 'extra.ts', content: 'export type Value = 2' }),
  )
  assert.match(regression, /Probe recheck.*TS2322/i)
})

test('an unrelated failure or a stale file cannot claim a verified candidate', async () => {
  await using app = await fixture()
  await app.run(edit('data: T', 'data: T extends number ? 1 : 2'))
  const source = "import type {Field} from './api'\nconst a: Field<1>={data:2}"
  assert.doesNotMatch(await app.run(probe(source + '\nconst err: 1 = 2')), /passes this probe/i)
  await writeFile(
    join(app.dir, 'field.ts'),
    'export type Field<T>={data: T extends number ? 1 : 3}',
  )
  assert.doesNotMatch(await app.run(probe(source)), /passes this probe/i)
})

test('a helper with multiple generics cannot hide a later concrete compiler example', async () => {
  await using app = await fixture()
  const text =
    'type Helper<A,B> = A extends B ? A : B\nexport type Match<T> = [T] extends [number] ? 1 : 0'
  const review = await app.run(call('write', { path: 'multi.ts', content: text }))
  assert.match(review, /Match<1> = 1.*two-way.*0/i)
})

test('probe events distinguish diagnostics from tool failures and never include example source', async () => {
  await using app = await fixture()
  const events: unknown[] = []
  app.ctx.on('code/probe', (event, signal) => {
    assert.equal(signal, app.signal)
    events.push(event)
  })
  await app.run(probe(assertion))
  await app.run(edit('data: T', 'readonly data: T'))
  assert.deepEqual(events, [
    { passed: false, recheck: false },
    { passed: true, recheck: true },
  ])
})

test('invalid probe syntax cannot replace working examples and typed assignments can supersede them', async () => {
  await using app = await fixture()
  const value = "import type { Field } from './api'\nconst current: Field<42> = {data:42}"
  assert.match(await app.run(probe(assertion)), /TS2344/)
  assert.match(await app.run(probe(value)), /probe passed/)
  const invalid = assertion.replace('Check =', 'Check:')
  assert.match(await app.run(probe(invalid)), /TS1005/)
  assert.match(await app.run(edit('data: T', 'data: string')), /recheck.*TS2322/)
  assert.match(await app.run(edit('data: string', 'data: T')), /recheck passed/)
})

test('a public alias fixed at a generic default is distinguished from a forwarded parameter', async () => {
  await using app = await fixture()
  const body = 'type Base<T = string> = { value:T }\nexport type Public = Base'
  const report = await app.run(call('write', { path: 'model.ts', content: body }))
  assert.match(report, /Public.*not generic.*Base/)
  const next = await app.run(edit('Public = Base', 'Public<T = string> = Base<T>', 'model.ts'))
  assert.doesNotMatch(next, /not generic/)
  assert.equal(app.ctx.bail('agent/block', app.signal), undefined)
})

test('type review exercises a separate key parameter constrained to the input map', async () => {
  await using app = await fixture()
  const report = await app.run(
    call('write', {
      path: 'kind.ts',
      content: 'type Label<M, K extends keyof M> = M[K] extends number ? "count" : "other"',
    }),
  )
  assert.match(report, /Label<.*sample: 1.*"sample".*"count".*two-way.*"other"/i)
})
