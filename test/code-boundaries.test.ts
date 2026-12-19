import assert from 'node:assert/strict'
import { mkdtempDisposable, readdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createHarness } from '../src/preset.ts'

async function review(content: string, path = 'types.ts', users: Record<string, string> = {}) {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'aicode-type-boundary-'))
  for (const [name, text] of Object.entries(users)) await writeFile(join(dir.path, name), text)
  const ctx = await createHarness({
    root: dir.path,
    write: true,
    checkCode: true,
    model: {
      async complete() {
        throw Error('no provider')
      },
    },
  })
  await using _closed = { [Symbol.asyncDispose]: ctx.fiber.dispose }
  const signal = new AbortController().signal
  const [result] = await ctx.tools.batch(
    [{ id: 'sample', name: 'write', arguments: JSON.stringify({ path, content }) }],
    signal,
  )
  assert.ok(result?.ok, result?.content)
  assert.equal(ctx.bail('agent/block', signal), undefined)
  assert.deepEqual((await readdir(dir.path)).sort(), [path, ...Object.keys(users)].sort())
  assert.equal(await readFile(join(dir.path, path), 'utf8'), content)
  assert.ok(result.content.split('Compiler example').length <= 2)
  return result.content
}

test('a conditional with two open parameters exposes distribution over a mixed union', async () => {
  const result = await review('export type Keep<T,U> = T extends U ? T : never')
  assert.match(result, /Keep<"sample" \| 1, "sample"> = "sample"/)
  assert.match(result, /non-distributive.*\[T\] extends \[U\].*never/i)
})

test('never produces a compiler observation even when no strict subtype exists', async () => {
  const result = await review('type Empty<T> = T extends never ? "yes" : "no"')
  assert.match(result, /Empty<never> = never.*\[T\] extends \[never\].*"yes"/)
  const wrapped = await review('type Wrapped<T> = [T] extends [never] ? true : false')
  assert.match(wrapped, /Wrapped<never> = true.*unwrapped.*never/i)
})

test('recursive infer compares a small tuple union without evaluating any user code', async () => {
  const report = await review(
    [
      'type Flatten<T> = T extends readonly (infer E)[] ? Flatten<E> : T',
      'throw Error("must never execute")',
    ].join('\n'),
  )
  assert.match(report, /Flatten<\["sample"\] \| 1> = .*"sample".*tuple.*\["sample"\]/i)
  const head = await review(
    'type Head<T extends readonly unknown[]> = T extends readonly [infer H, ...infer Tail] ? H : never',
  )
  assert.match(head, /Head<\["sample"\] \| \[\]> = "sample".*tuple.*never/i)
})

test('multi-parameter mapped properties and key constraints use a checked strict subtype', async () => {
  const result = await review(
    'export type PickKeys<M,U> = { [K in keyof M]: M[K] extends U ? K : never }[keyof M]',
  )
  assert.match(result, /PickKeys<\{ sample: "sample" \}, string> = "sample".*two-way.*never/i)
  const withKey = await review(
    'type Kind<M,K extends keyof M,U> = M[K] extends U ? "ok" : "different"',
  )
  assert.match(
    withKey,
    /Kind<\{ sample: "sample" \}, "sample", string> = "ok".*two-way.*"different"/i,
  )
})

test('a mapped export shows concrete public shapes even when a reversed guard compiles', async () => {
  const result = await review(
    'export type Flags<T> = { [P in keyof T]: undefined extends T[P] ? { set: T[P] } : { clear: true } }[keyof T]',
  )
  assert.match(result, /Flags<\{ item: void \}> = \{ set: void; \}/)
  assert.match(result, /Flags<\{ item: undefined \}> = \{ set: undefined; \}/)
  assert.match(result, /undefined extends void/i)
  assert.match(result, /Flags<\{ item: void \| number \}>/)
  assert.match(result, /Flags<\{\}> = never/)
})

test('a per-key callback can hide a wider union in an unchanged generic behind a barrel', async () => {
  const report = await review(
    "import type {Actions, Job as J} from './api'\n" +
      'export type Queue = { [A in keyof Actions]: (job: J<A>) => void }',
    'queue.ts',
    {
      'api.ts': "export type {Actions, Job} from './model'",
      'model.ts':
        'export interface Actions { save: {uid: number}; reset: undefined }\n' +
        'export type Job<P extends keyof Actions = keyof Actions> = { action:P; input:Actions[P] }',
      'run.ts':
        "import type {Queue} from './queue'\n" +
        'const q: Queue = { save(job) { job.input.uid.toFixed() }, reset(job) { const x: undefined = job.input } }',
    },
  )
  assert.match(report, /J<"save" \| "reset">.*wider.*J<"save"> \| J<"reset">/i)
  assert.match(report, /J<never>.*not never.*Job.*P extends unknown/i)
  assert.doesNotMatch(report, /Queue\[|probe passed|contracts passed/)
})

test('a callback using a defaulted union reports which key can receive other variants', async () => {
  const source = [
    'interface Data { assign: string; clear: null }',
    'type Command<C extends keyof Data = keyof Data> = C extends unknown ? { op:C; arg:Data[C] } : never',
    'export type Consumers = { [P in keyof Data]?: (value: Command) => void }',
  ].join('\n')
  const wide = await review(source)
  assert.match(wide, /Consumers\["assign"\].*wider.*Command<"assign">.*Command<P>/)
  assert.doesNotMatch(wide, /Command<never>/)
  const precise = await review(source.replace('value: Command', 'value: Command<P>'))
  assert.doesNotMatch(precise, /Consumers\[|wider than|Command<never>/)
})

test('open keyed payloads use an independent record to detect Cartesian products', async () => {
  const source = 'export type Choice<T, S extends keyof T = keyof T> = { tag:S; payload:T[S] }'
  const result = await review(source)
  assert.match(result, /Choice<.*"a" \| "b"> is wider than/)
  assert.match(result, /Candidate passes.*S extends unknown/)
  const paired = await review(
    source.replace('= { tag:', '= S extends unknown ? { tag:') + ' : never',
  )
  assert.doesNotMatch(paired, /wider than|Candidate passes/)
  const impossible = await review(source.replace('Choice<T,', 'Choice<T extends {other:string},'))
  assert.doesNotMatch(impossible, /wider than|Candidate passes/)
})

test('correlation compares distinct field types and ignores unrestricted heterogeneous records', async () => {
  const table = 'interface Ops { add: number; drop: number; query: boolean }\n'
  const item = 'export type Request<X extends keyof Ops> = { op:X; arg:Ops[X] }'
  assert.match(await review(table + item), /Request<"add" \| "query">.*wider than/)
  const separate = await review(table + item.replace('arg:Ops[X]', 'arg:Ops[keyof Ops]'))
  const equivalent = await review(table.replace('boolean', 'number') + item)
  const distributed = await review(
    table + item.replace(' = ', ' = X extends unknown ? ') + ' : never',
  )
  assert.doesNotMatch(
    separate + equivalent + distributed,
    /Type review|wider than|paired|Request<never>/,
  )
})

test('mapped constraints reveal optional callable properties accepted at instantiation', async () => {
  const source =
    'type Handler = (event: number) => unknown\n' +
    'export type Events<M extends { [P in keyof M]: Handler }> = ' +
    '{ [P in keyof M]: ReturnType<M[P]> }'
  const loose = await review(source)
  assert.match(loose, /Events.*accepts.*item\?:.*-\?/i)
  assert.match(loose, /in memory.*"new":"Events<M extends \{ \[P in keyof M\]-\?: Handler \}>"/i)
  assert.doesNotMatch(loose, /probe passed|contracts passed|TS2578/i)
  const strict = await review(source.replace('keyof M]: Handler', 'keyof M]-?: Handler'))
  assert.doesNotMatch(strict, /accepts|item\?:/i)
})

test('a checked callback constraint preserves named consumers and stays off disk', async () => {
  const source =
    'export type Each<F> = { [P in keyof F]: F[P] extends (n: bigint) => infer R ? R : never }'
  const report = await review(source, 'api.ts', {
    'use.ts': [
      "import type {Each} from './api'",
      'interface Handlers { readonly size: (n: bigint) => 3 }',
      'export const values: Each<Handlers> = { size: 3 }',
    ].join('\n'),
  })
  assert.match(
    report,
    /in memory.*reject.*"path":"api.ts","old":"Each<F>","new":"Each<F extends .*arg: bigint/i,
  )
  assert.doesNotMatch(report, /probe passed|contracts passed/i)
})

test('a callback constraint that would reject a current consumer receives no recommendation', async () => {
  const report = await review(
    'export type Values<G> = { [P in keyof G]: G[P] extends (x:number) => infer R ? R : never }',
    'model.ts',
    {
      'api.ts': "export type {Values} from './model'",
      'client.ts':
        "import type {Values} from './api'\nexport type Old = Values<{ f?: (x:number) => 1 }>",
    },
  )
  assert.match(report, /Values.*accepts.*item\?:/)
  assert.doesNotMatch(report, /in memory|edit \{|-\?/i)
})

test('a synthetic callback registry cannot merge with the project to make a repair pass', async () => {
  const report = await review(
    [
      'export type Values<T> = { [K in keyof T]: T[K] extends (n:string)=>infer R ? R : never }',
      'interface AICodeInputs {}',
      'type Chosen = "item" extends keyof AICodeInputs ? {item:(n:string)=>1} : {item:number}',
      'export type Existing = Values<Chosen>',
    ].join('\n'),
  )
  assert.match(report, /Values.*accepts at instantiation/)
  assert.doesNotMatch(report, /in memory|If intended, edit/i)
})

test('a callback trial changes only the optional modifier and preserves the original return type', async () => {
  const source =
    'export type Results<H extends { readonly [Key in keyof H]?: (x: number) => string }> = ' +
    '{ [Key in keyof H]: H[Key] extends (x: number) => infer Out ? Out : never }'
  const result = await review(source)
  assert.match(
    result,
    /in memory.*"new":"Results<H extends \{ readonly \[Key in keyof H\]-\?: \(x: number\) => string \}>"/i,
  )
})

test('callback maps distinguish a permissive constraint from a never result', async () => {
  const projection = '{ [K in keyof S]: S[K] extends (x: boolean) => infer V ? V : never }'
  const open = await review('export type Responses<S> = ' + projection)
  assert.match(open, /Responses.*accepts.*item: 0.*item\?:.*never result/i)
  assert.match(open, /S extends \{ \[K in keyof S\]-\?: \(arg: boolean\) => unknown \}/)
  const wrapped = await review(
    'export type Responses<S extends object> = S extends object ? ' + projection + ' : never',
  )
  assert.match(wrapped, /Responses.*accepts.*item: 0.*arg: boolean/i)
  assert.doesNotMatch(open, /two-way assignability|Compiler example/i)
  const variadic = await review(
    'export type Responses<S extends Record<keyof S, (...args: any[]) => unknown>> = ' +
      '{ [K in keyof S]: Awaited<ReturnType<S[K]>> }',
  )
  assert.match(variadic, /Responses.*accepts.*x: 0.*y: unknown/i)
  assert.doesNotMatch(variadic, /item\?:|item: 0/)
})

test('callback classifiers, fallback transforms and key filters keep non-callback inputs', async () => {
  for (const branch of ['true : false', 'R : T[K]', 'K : never', 'true : never']) {
    const report = await review(
      'export type Classify<T> = { [K in keyof T]: T[K] extends (n:string) => infer R ? ' +
        branch +
        ' }',
    )
    assert.doesNotMatch(report, /accepts at instantiation|never result|If intended, edit/i)
  }
  const local = await review(
    'type ReturnType<T> = true\n' +
      'export type Keys<T> = { [K in keyof T]: T[K] extends (n:string)=>unknown ? ReturnType<T[K]> : never }',
  )
  assert.doesNotMatch(local, /accepts at instantiation|If intended, edit/i)
  const filtered = await review(
    'export type OnlyHandlers<T> = { [K in keyof T as T[K] extends (n:string)=>unknown ? K : never]: ' +
      'T[K] extends (n:string)=>infer R ? R : never }',
  )
  assert.doesNotMatch(filtered, /accepts at instantiation|If intended, edit/i)
})

test('callback projections can wrap an inferred return or use the built-in ReturnType', async () => {
  for (const transform of [
    '(n:string) => infer R ? Awaited<R>',
    '(n:string) => unknown ? ReturnType<T[K]>',
  ]) {
    const report = await review(
      'type Fail = never\nexport type Values<T> = { [K in keyof T]: T[K] extends ' +
        transform +
        ' : Fail }',
    )
    assert.match(report, /Values.*accepts at instantiation.*If intended, edit/i)
  }
})

test('exported tuple observations expose distribution and readonly mismatches in a private helper', async () => {
  const output = await review(
    'type Test<L, V> = L extends [infer T, ...infer Rest] ? T extends V ? "yes" : Test<Rest, V> : "no"\n' +
      'export type Exists<L extends readonly unknown[], V> = Test<L,V>',
  )
  assert.match(output, /Exists<readonly \[1, 2\], 2> = "no"/)
  assert.match(output, /Exists<\[1, 2\], 2> = "yes"/)
  assert.match(output, /Exists<\[never\], never> = never/)
  assert.match(output, /Exists<\["x", "x" \| true\], "x" \| true> = "yes"/)
})

test('a list of keys probes optional values, numeric keys, repetition and ordinary arrays', async () => {
  const result = await review(
    'export type Slots<Row, Keys extends readonly (keyof Row)[]> = { [I in keyof Keys]: Row[Keys[I]] }',
  )
  assert.match(result, /Slots<.*readonly \[2, "a", 2\]> = readonly \["x", 1 \| undefined, "x"\]/)
  assert.match(result, /Slots<.*?, \[2, "a", 2\]> = \["x", 1 \| undefined, "x"\]/)
  assert.match(result, /Slots<.*?, \(2 \| "a"\)\[\]> = \(.*undefined.*\)\[\]/)
  assert.doesNotMatch(result, /"missing"\]> = |TS\d{4}|naked conditional/)
})

test('a rejected key is distinct from accepting the argument and returning never', async () => {
  const alias =
    'export type Read<R, P extends readonly PropertyKey[]> = P[number] extends keyof R ? R[P[number]] : never'
  const loose = await review(alias)
  assert.match(loose, /Read<.*?, \["missing"\]> = never/)
  assert.match(loose, /never.*instantiat/i)
  const strict = await review(alias.replace('readonly PropertyKey[]', 'ReadonlyArray<keyof R>'))
  assert.match(strict, /Read<.*?readonly \[2, "a", 2\]>/)
  assert.doesNotMatch(strict, /"missing"\]> = |TS\d{4}/)
})

test('mapped key lookups can use a string-only constraint or a named key array', async () => {
  const loose = await review(
    'export type Labels<T, L extends readonly string[]> = { [I in keyof L]: T[L[I] & keyof T] }',
  )
  assert.match(loose, /Labels<.*?, \["missing"\]> = \[never\]/)
  assert.match(
    loose,
    /Labels<.*?readonly \["b", "a", "b"\]> = readonly \["x", 1 \| undefined, "x"\]/,
  )
  const named = await review(
    'type Keys<T> = (keyof T)[]\nexport type Values<T, L extends Keys<T>> = T[L[number]]',
  )
  assert.match(named, /Values<.*?, \[2, "a", 2\]>/)
  assert.doesNotMatch(named, /readonly \[|"missing"\]> = /)
})

test('an independent array and unrelated key queries retain the element samples', async () => {
  const result = await review(
    'export type Separate<Row, L extends readonly unknown[]> = [keyof Row, L[number]]',
  )
  assert.match(result, /Separate<2, readonly \[1, 2\]>/)
  assert.match(result, /naked conditional/)
  assert.doesNotMatch(result, /"missing"|\[2, "a", 2\]/)
})

test('ambient declarations allow isolated examples after semicolons and line comments', async () => {
  const source = 'export type Group<T, Keys extends keyof T> = Pick<T,Keys>; // public'
  for (const path of ['types.d.ts', 'model.d.mts', 'model.d.cts']) {
    const report = await review(source, path)
    assert.match(report, /Assignable to Group<.*none: false; a: false; b: true; both: true;/)
  }
})

test('a key selection shows concrete assignability for an explicit subset and the default', async () => {
  const choose =
    'export type One<Row, Keys extends keyof Row = keyof Row> = ' +
    '{ [P in Keys]: Required<Pick<Row,P>> & Partial<Pick<Row,Exclude<Keys,P>>> }[Keys] & Omit<Row,Keys>'
  const loose = await review(choose)
  assert.match(loose, /Assignable to One<.*"a" \| "b">.*none: false; a: true; b: true; both: true;/)
  assert.match(loose, /One<\{ a\?: number; b: string \}>.*both: true;/)
  const strict = await review(
    choose.replace('Pick<Row,Exclude<Keys,P>>', 'Record<Exclude<Keys,P>, never>'),
  )
  assert.match(strict, /One<.*"a" \| "b">.*none: false; a: true; b: true; both: false;/)
  assert.match(strict, /One<\{ a\?: number; b: string \}>.*both: false;/)
  assert.doesNotMatch(strict, /probe passed|contracts passed/i)
})

test('key observations skip non-object outputs and unsupported inputs without hiding valid ones', async () => {
  const value = await review('export type Value<T, K extends keyof T> = T[K]')
  const limited = await review(
    'export type Limited<T extends {id: number}, K extends keyof T> = Pick<T,K>',
  )
  const shadow = await review(
    'export type Inputs<R, K extends keyof R> = Partial<Pick<R,K>> & Omit<R,K>',
  )
  assert.doesNotMatch(value + limited, /Assignable to|both: false|TS\d{4}/)
  assert.match(shadow, /Assignable to Inputs<.*none: true; a: true; b: true; both: true;/)
  assert.equal(shadow.split('Assignable to').length, 2)
})

test('two-way tuple assignability can be compared with generic functions for any', async () => {
  const pair = await review('type Pair<A,B> = [A,B] extends [B,A] ? true : false')
  assert.match(pair, /Pair<any, string> = true.*generic.*false/i)
  const nested = await review(
    'type Both<T,U> = [T] extends [U] ? [U] extends [T] ? "same" : "different" : "different"',
  )
  assert.match(nested, /Both<any, string> = "same".*generic.*"different"/i)
})

test('two-way mapped guards expose the distinction between any and exact identity in the caller', async () => {
  for (const condition of [
    '[R[P], number] extends [number, R[P]]',
    '[R[P]] extends [number] ? [number] extends [R[P]]',
  ]) {
    const tail = condition.includes('?') ? ' : "other"' : ''
    const report = await review(
      'export type Field<R> = { [P in keyof R]: ' +
        condition +
        ' ? "numeric" : "other"' +
        tail +
        ' }[keyof R]',
    )
    assert.match(
      report,
      /Field<\{ sample: any \}> = "numeric".*Generic function comparison.*yields "other"/i,
    )
  }
})

test('invalid synthetic constraints, indistinguishable results and helper collisions stay advisory', async () => {
  for (const source of [
    'type Limited<T extends {name:string},U> = T extends U ? 1 : 0',
    'type Same<T,U> = T extends U ? 1 : 1',
    'type AICodeVariant = 0\ntype Other<T,U> = T extends U ? 1 : 0',
  ]) {
    const result = await review(source)
    assert.match(result, /Type review/)
    assert.doesNotMatch(result, /Compiler example|TS\d{4}|AICodeVariant/)
  }
})

test('an inner tuple-head comparison wins over the outer recursive case and offers the exact candidate', async () => {
  const source =
    'export type Search<T extends readonly unknown[], V> = T extends readonly [infer H, ...infer R] ? H extends V ? true : Search<R, V> : false'
  const result = await review(source)
  assert.match(result, /Search<\["sample"\], string> = true.*H extends V.*<.*>\(\).*yields false/)
  assert.doesNotMatch(result, /Non-distributive tuple check/)
})

test('the sample follows numeric constraints, reverse operands and a trailing default accumulator', async () => {
  const result = await review(
    'type Scan<V extends number,T extends readonly number[],A extends unknown[] = []> = T extends readonly [infer Item, ...infer Rest extends number[]] ? [V] extends [Item] ? "hit" : Scan<V,Rest,A> : "miss"',
  )
  assert.match(result, /Scan<1, \[number\]> = "hit".*\[V\] extends \[Item\].*yields "miss"/)
})

test('an earlier private comparison helper does not hide the behavior of its recursive caller', async () => {
  const result = await review(
    [
      'type Test<L,R> = [L,R] extends [R,L] ? true : false',
      'export type Member<Bag extends readonly unknown[], Needle> = Bag extends readonly [infer Value,...infer Rest] ? Test<Value, Needle> extends true ? "found" : Member<Rest, Needle> : "absent"',
    ].join('\n'),
  )
  assert.match(
    result,
    /Member<\[any\], string> = "found".*Test<Value, Needle> extends true.*yields "absent"/,
  )
})

test('a proposed inner comparison passes a failing probe in memory without touching the source', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'aicode-type-check-'))
  const ctx = await createHarness({
    root: dir.path,
    write: true,
    checkCode: true,
    model: {
      async complete() {
        throw Error('no provider')
      },
    },
  })
  await using _closed = { [Symbol.asyncDispose]: ctx.fiber.dispose }
  const signal = new AbortController().signal
  const content =
    'export type Check<Set extends unknown[],Key> = Set extends [infer N,...infer R] ? [N] extends [Key] ? true : Check<R,Key> : false'
  const [created] = await ctx.tools.batch(
    [{ id: 'sample', name: 'write', arguments: JSON.stringify({ path: 'types.ts', content }) }],
    signal,
  )
  assert.ok(created?.ok)
  const source =
    "import type {Check} from './types'\ntype Test=AICodeExpect<AICodeEqual<Check<[1],number>,false>>"
  const [result] = await ctx.tools.batch(
    [{ id: 'check', name: 'code', arguments: JSON.stringify({ op: 'probe', source }) }],
    signal,
  )
  assert.match(
    result!.content,
    /Candidate passes this probe in memory only.*"old":"\[N\] extends \[Key\]"/,
  )
  assert.equal(await readFile(join(dir.path, 'types.ts'), 'utf8'), content)
})
