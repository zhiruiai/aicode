import assert from 'node:assert/strict'
import { mkdtempDisposable, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { boot } from '../src/core/index.ts'
import { createHarness } from '../src/preset.ts'
import { codeIntelligence } from '../src/plugins/code/index.ts'
import { permissions, register, toolkit } from '../src/plugins/tools.ts'
import { workspaceTools } from '../src/plugins/workspace/index.ts'

const temporary = () => mkdtempDisposable(join(tmpdir(), 'aicode-check-code-'))
const call = (name: string, args: object) => ({ name, id: name, arguments: JSON.stringify(args) })
async function check(root: string, verify = true) {
  const ctx = await boot([
    permissions({ write: true }),
    toolkit(),
    register('workspace', workspaceTools(root)),
    codeIntelligence(root, { verify }),
  ])
  const signal = new AbortController().signal
  return {
    async run(name: string, args: object) {
      const [result] = await ctx.tools.batch([call(name, args)], signal)
      assert.ok(result)
      return result
    },
    blocked: () => ctx.bail('agent/block', signal),
    [Symbol.asyncDispose]: ctx.fiber.dispose,
  }
}

test('new syntax errors prevent completion until repaired, even across unrelated successful edits', async () => {
  await using dir = await temporary()
  await using app = await check(dir.path)
  const path = 'tuple.ts'
  const broken = await app.run('write', { path, content: 'export type Tuple = ;' })
  assert.equal(broken.ok, true)
  assert.match(broken.content, /tuple\.ts:1:\d+ TS1110/)
  assert.match(app.blocked() ?? '', /TS1110/)
  await app.run('write', { path: 'notes.md', content: 'note' })
  await app.run('write', { path: 'clean.ts', content: 'export {}' })
  assert.ok(app.blocked())
  await app.run('edit', { path, old: '= ;', new: '= [];' })
  assert.equal(app.blocked(), undefined)
})

test('a new invalid readonly modifier blocks completion until its target is corrected', async () => {
  await using dir = await temporary()
  const path = 'values.ts'
  await writeFile(join(dir.path, path), 'export type Values<T> = Array<T>')
  await using app = await check(dir.path)
  const result = await app.run('edit', { path, old: 'Array<T>', new: 'readonly Array<T>' })
  assert.match(result.content, /TS1354/)
  assert.match(app.blocked() ?? '', /TS1354/)
  await app.run('edit', { path, old: 'readonly Array<T>', new: 'readonly T[]' })
  assert.equal(app.blocked(), undefined)
})

test('edits to public declaration files check semantic errors even without an importing consumer', async () => {
  await using dir = await temporary()
  const path = 'result.d.ts'
  await writeFile(join(dir.path, path), 'export type Result<T> = Pick<{ok: T}, "ok">')
  await using app = await check(dir.path)
  const result = await app.run('edit', { path, old: '"ok"', new: '"missing"' })
  assert.match(result.content, /TS2344/)
  assert.match(app.blocked() ?? '', /TS2344/)
  await app.run('edit', { path, old: '"missing"', new: '"ok"' })
  assert.equal(app.blocked(), undefined)
})

test('a missing interface index signature explains how to constrain just declared fields', async () => {
  await using dir = await temporary()
  const path = 'scores.ts'
  await writeFile(
    join(dir.path, path),
    'interface Grades { readonly math: number }\ntype Scores<T> = keyof T\ntype Subjects = Scores<Grades>',
  )
  await using app = await check(dir.path)
  const issue = await app.run('edit', {
    path,
    old: 'Scores<T>',
    new: 'Scores<T extends Record<string, number>>',
  })
  assert.match(issue.content, /TS2344.*Record<keyof T, V>/s)
  await app.run('edit', { path, old: 'Record<string, number>', new: 'Record<keyof T, number>' })
  assert.equal(app.blocked(), undefined)
})

test('a requested public type missing from a named entry point is flagged after editing its definition', async () => {
  await using dir = await temporary()
  const root = dir.path
  await writeFile(join(root, 'widget.d.ts'), 'export type Widget = number')
  await writeFile(join(root, 'other.d.ts'), 'export type Other = string')
  await writeFile(join(root, 'public.d.ts'), "export { Other } from './other'")
  const outputs: string[] = []
  let first = true
  const app = await createHarness({
    root,
    checkCode: true,
    write: true,
    model: {
      async complete({ messages }) {
        if (first) {
          first = false
          return {
            content: '',
            calls: [call('edit', { path: 'widget.d.ts', old: 'number', new: 'boolean' })],
          }
        }
        outputs.push(messages.at(-1)!.content)
        return { content: 'reviewed', calls: [] }
      },
    },
  })
  await using _close = { [Symbol.asyncDispose]: app.fiber.dispose }
  const prompt = 'Update Widget in widget.d.ts and export it from public.d.ts'
  await app.agent.run(prompt)
  assert.match(outputs[0]!, /public\.d\.ts does not export Widget.*widget\.d\.ts/)
  first = true
  await writeFile(join(root, 'widget.d.ts'), 'export type Widget = number')
  await writeFile(join(root, 'public.d.ts'), "export * from './widget'")
  await app.agent.run(prompt)
  assert.doesNotMatch(outputs[1]!, /does not export/)
  first = true
  await writeFile(join(root, 'widget.d.ts'), 'export type Widget = number')
  await writeFile(join(root, 'public.d.ts'), "export { Other } from './other'")
  await app.agent.run('Update Widget in widget.d.ts. Leave public.d.ts alone.')
  assert.doesNotMatch(outputs[2]!, /does not export/)
})

test('a changed signature is checked against transitive local consumers and unrelated files stay out', async () => {
  await using dir = await temporary()
  await writeFile(join(dir.path, 'math.ts'), 'export function twice(n: number) { return n }')
  await writeFile(join(dir.path, 'api.ts'), "export { twice } from './math.js'")
  await writeFile(
    join(dir.path, 'client.ts'),
    "import { twice } from './api.js'\nexport const result = twice(42)",
  )
  await writeFile(join(dir.path, 'other.ts'), 'export const error: number = "oops"')
  await using app = await check(dir.path)
  const broken = await app.run('edit', { path: 'math.ts', old: 'number', new: 'string' })
  assert.match(broken.content, /client\.ts:2:\d+ TS2345/)
  assert.doesNotMatch(broken.content, /other\.ts/)
  await app.run('edit', { path: 'client.ts', old: '42', new: '"42"' })
  assert.equal(app.blocked(), undefined)
})

test('existing errors may move, duplicate new errors count and absent external types do not block', async () => {
  await using dir = await temporary()
  const path = 'lib.ts'
  await writeFile(join(dir.path, path), 'export const bad:number="oops"')
  await using app = await check(dir.path)
  const moved = await app.run('edit', {
    path,
    old: 'export',
    new: "import external from 'unknown-dep'\nimport local from './absent'\nconsole.log(external,local)\nexport",
  })
  assert.equal(app.blocked(), undefined)
  assert.match(moved.content, /No new errors.*existing: 1/i)
  const broken = await app.run('edit', {
    path,
    old: 'export',
    new: 'export const another:number="oops"\nexport',
  })
  assert.match(broken.content, /TS2322/)
  assert.doesNotMatch(broken.content, /TS2307|TS2584/)
  assert.ok(broken.content.length < 2200)
})

test('verification is opt-in and ignores rejected writes, unrelated files and generated output', async () => {
  await using dir = await temporary()
  await using off = await check(dir.path, false)
  await off.run('write', { path: 'app.js', content: 'const bad = ;' })
  assert.equal(off.blocked(), undefined)
  await using on = await check(dir.path)
  const failed = await on.run('write', { path: 'app.js', content: 'bad' })
  assert.equal(failed.ok, false)
  await on.run('write', { path: 'dist/bad.js', content: 'const bad = ;' })
  await on.run('write', { path: 'text.md', content: 'const bad = ;' })
  assert.equal(on.blocked(), undefined)
  await on.run('write', { path: 'source.js', content: 'const invalid = ;' })
  assert.match(on.blocked() ?? '', /source\.js.*TS1/)
})

test('a scripted agent cannot present a final answer or commit a session after a failed edit check', async () => {
  await using dir = await temporary()
  let step = 0
  const app = await createHarness({
    root: dir.path,
    write: true,
    checkCode: true,
    model: {
      async complete({ messages, onText }) {
        if (!step++)
          return {
            content: '',
            calls: [call('write', { path: 'tuple.ts', content: 'export type Result = ;' })],
          }
        assert.match(messages.at(-1)?.content ?? '', /tuple\.ts.*TS1110/)
        onText('success')
        return { content: 'success', calls: [] }
      },
    },
  })
  try {
    const streamed: string[] = []
    app.on('agent/event', (event) => {
      if (event.type === 'text') streamed.push(event.text)
    })
    await assert.rejects(app.agent.run('implement', { session: 'blocked' }), /TS1110/)
    assert.deepEqual(streamed, [])
    assert.equal(step, 3, 'one nudge for the same failure')
    assert.deepEqual(app.sessions.history('blocked'), [])
  } finally {
    await app.fiber.dispose()
  }
})

test('edited files take priority over unrelated files in a full bounded index', async () => {
  await using dir = await temporary()
  await Promise.all(
    Array.from({ length: 256 }, (_, i) => writeFile(join(dir.path, `f${i}.ts`), 'export {}')),
  )
  await using app = await check(dir.path)
  const broken = await app.run('write', {
    path: 'nested/changed.ts',
    content: 'export type Missing = ;',
  })
  assert.match(broken.content, /nested\/changed\.ts.*TS1110/)
  assert.ok(app.blocked())
})

test('cancellation after a write interrupts verification and does not poison future turns', async () => {
  await using dir = await temporary()
  const ctx = await boot([
    permissions({ write: true }),
    toolkit(),
    register('workspace', workspaceTools(dir.path)),
    codeIntelligence(dir.path, { verify: true }),
  ])
  try {
    const abort = new AbortController()
    ctx.on('tool/end', () => abort.abort())
    await assert.rejects(
      ctx.tools.batch([call('write', { path: 'cancel.ts', content: 'const x=;' })], abort.signal),
      { name: 'AbortError' },
    )
    const next = new AbortController().signal
    await ctx.tools.batch([call('write', { path: 'next.ts', content: 'export {}' })], next)
    assert.equal(ctx.bail('agent/block', next), undefined)
  } finally {
    await ctx.fiber.dispose()
  }
})

test('an early final after a failed edit gets a bounded repair turn with the real diagnostic', async (t) => {
  await using dir = await temporary()
  await writeFile(join(dir.path, 'x.ts'), 'export const x = 1')
  let step = 0
  const ctx = await createHarness({
    root: dir.path,
    write: true,
    checkCode: true,
    steps: 5,
    model: {
      async complete({ messages, onText }) {
        const edit = (value: string) => call('edit', { path: 'x.ts', whole: true, new: value })
        switch (++step) {
          case 1:
            return { content: '', calls: [call('read', { path: 'x.ts' })] }
          case 2:
            return { content: '', calls: [edit('export const x = ;')] }
          case 3:
            onText('false success')
            return { content: 'false success', calls: [] }
          case 4:
            assert.match(messages.at(-1)!.content, /x\.ts.*TS\d+/)
            assert.match(messages.at(-1)!.content, /repair/i)
            assert.doesNotMatch(JSON.stringify(messages), /false success/)
            return {
              content: '',
              calls: [call('edit', { path: 'x.ts', old: 'x = ;', new: 'x = 2' })],
            }
          default:
            return { content: 'fixed', calls: [] }
        }
      },
    },
  })
  t.after(ctx.fiber.dispose)
  const stream: string[] = []
  ctx.on('agent/event', (e) => {
    if (e.type === 'text') stream.push(e.text)
  })
  const result = await ctx.agent.run('repair it', { session: 'retry' })
  assert.equal(result.steps, 5)
  assert.equal(result.answer, 'fixed')
  assert.deepEqual(stream, [])
  assert.deepEqual(ctx.sessions.history('retry'), [{ prompt: 'repair it', answer: 'fixed' }])
})

test('generic conditional edits suggest boundary probes once and return usable whole-edit versions', async () => {
  await using dir = await temporary()
  await using app = await check(dir.path)
  const path = 'types.ts'
  const first = await app.run('write', {
    path,
    content: 'export type Choose<T> = T extends string ? 1 : 0',
  })
  assert.match(first.content, /assignability/)
  const version = /version ([a-f0-9]{16})/.exec(first.content)![1]
  const second = await app.run('edit', {
    path,
    version,
    whole: true,
    new: 'export type Choose<T> = [T] extends [string] ? 1 : 0',
  })
  assert.equal(second.ok, true)
  assert.doesNotMatch(second.content, /assignability/)
  const next = /version ([a-f0-9]{16})/.exec(second.content)![1]
  assert.notEqual(next, version)
  const stale = await app.run('edit', { path, version, whole: true, new: 'export {}' })
  assert.equal(stale.ok, false)
})

test('conditional feedback shows the compiler result for a narrower mapped input without imposing a test', async () => {
  await using dir = await temporary()
  await using app = await check(dir.path)
  const path = 'optional.ts'
  const report = await app.run('write', {
    path,
    content:
      'export type Wire<T> = { [P in keyof T]: T[P] extends void ? "skip" : "send" }[keyof T]',
  })
  assert.equal(report.ok, true)
  assert.match(report.content, /undefined.*void/)
  assert.match(report.content, /Wire<\{.*undefined.*\}>.*"skip"/)
  assert.match(report.content, /two-way.*"send"/i)
  assert.equal(app.blocked(), undefined)
  const index = await app.run('code', { op: 'symbols', query: 'AICodeExample' })
  assert.equal(index.content, '(none)')
})

test('compiler feedback handles ordinary literal subtypes and renders the actual branch only once', async () => {
  await using dir = await temporary()
  await using app = await check(dir.path)
  const content = 'export type Flag<A> = A extends number ? "numeric" : "other"'
  const report = await app.run('write', { path: 'flags.ts', content })
  assert.match(report.content, /Flag<\d+>.*"numeric"/)
  assert.match(report.content, /two-way.*"other"/i)
  const again = await app.run('write', { path: 'flags2.ts', content })
  assert.doesNotMatch(again.content, /Flag</)
  assert.equal(app.blocked(), undefined)
})

test('type review can instantiate a file-private helper with relative imports and keeps the overlay private', async () => {
  await using dir = await temporary()
  await using app = await check(dir.path)
  await app.run('write', { path: 'sub/config.ts', content: 'export type Base = number' })
  const result = await app.run('write', {
    path: 'sub/map.ts',
    content:
      "import type { Base } from './config'\ntype Filter<M> = { [K in keyof M]: M[K] extends Base ? K : never }[keyof M]\nexport type Envelope<T>={ value: Filter<T> }",
  })
  assert.match(result.content, /Filter<\{.*sample: 1.*\}>.*"sample"/)
  assert.equal((await app.run('code', { op: 'diagnostics', path: 'sub/map.ts' })).content, '(none)')
})

test('mapped result observations follow a conditional helper through a re-export', async () => {
  await using dir = await temporary()
  await writeFile(
    join(dir.path, 'predicate.ts'),
    'export type Missing<T> = [T] extends [void] ? true : false',
  )
  await writeFile(join(dir.path, 'helpers.ts'), "export type {Missing as Empty} from './predicate'")
  await using app = await check(dir.path)
  const result = await app.run('write', {
    path: 'flags.ts',
    content:
      "import type {Empty} from './helpers'\nexport type Flags<T> = { [P in keyof T]: Empty<T[P]> extends true ? 'drop' : 'keep' }",
  })
  assert.match(result.content, /Flags<\{ item: undefined \}> = \{ item: "drop"; \}/)
  assert.match(result.content, /Flags<\{ item: void \| number \}> = \{ item: "keep"; \}/)
  assert.equal(app.blocked(), undefined)
})

test('an unrelated two-argument predicate does not suggest replacing it with equality', async () => {
  await using dir = await temporary()
  await writeFile(
    join(dir.path, 'test.ts'),
    'export type Allowed<T,U> = [U] extends [number] ? true : false',
  )
  await using app = await check(dir.path)
  const result = await app.run('write', {
    path: 'map.ts',
    content:
      "import type { Allowed } from './test'\nexport type Label<T> = Allowed<T,number> extends true ? 'yes' : 'no'",
  })
  assert.ok(result.ok)
  assert.doesNotMatch(result.content, /Compiler example/)
})

test('a one-way helper with reversed parameters still exposes the narrower mapped input', async () => {
  await using dir = await temporary()
  await writeFile(
    join(dir.path, 'test.ts'),
    'export type Accepts<A,B> = [B] extends [A] ? true : false',
  )
  await using app = await check(dir.path)
  const result = await app.run('write', {
    path: 'map.ts',
    content:
      "import type { Accepts } from './test'\nexport type Labels<T> = { [K in keyof T]: Accepts<void,T[K]> extends true ? 'omit' : 'include' }[keyof T]",
  })
  assert.ok(result.ok)
  assert.match(
    result.content,
    /Labels<\{ sample: undefined \}> = "omit".*Two-way comparison.*yields "include"/,
  )
})

test('an indexed mapping delegated to a re-exported helper reveals dropped and split members', async () => {
  await using dir = await temporary()
  await writeFile(
    join(dir.path, 'field.ts'),
    "export type Field<T> = T extends number ? 'number' : 'other'",
  )
  await writeFile(join(dir.path, 'api.ts'), "export type { Field as Tag } from './field'")
  await using app = await check(dir.path)
  const result = await app.run('write', {
    path: 'tags.ts',
    content:
      "import type { Tag } from './api'\nexport type Tags<Row> = { [K in keyof Row]: Tag<Row[K]> }[keyof Row]",
  })
  assert.match(result.content, /Tags<\{ item: never \}> = never/)
  assert.match(
    result.content,
    /Tags<\{ item: number \| null \}> = "(number|other)" \| "(number|other)"/,
  )
  assert.match(result.content, /Tags<\{ item: any \}> = "(number|other)" \| "(number|other)"/)
  assert.equal(app.blocked(), undefined)
})

test('type review focuses on edited conditions and checks a tuple-wrapped comparison', async () => {
  await using dir = await temporary()
  const path = 'variants.ts'
  const original = 'export type Old<T> = T extends number ? true : false\n'
  await writeFile(join(dir.path, path), original)
  await using app = await check(dir.path)
  const other = await app.run('edit', {
    path,
    old: original,
    new: original + 'export const count=0\n',
  })
  assert.doesNotMatch(other.content, /Type review/)
  const next = await app.run('edit', {
    path,
    old: 'export const count=0',
    new: 'export type New<M> = { [K in keyof M]: [M[K]] extends [string] ? 10 : 20 }',
  })
  assert.match(next.content, /New<.*"sample".*10.*[Tt]wo-way.*20/)
  assert.doesNotMatch(next.content, /Old</)
})
