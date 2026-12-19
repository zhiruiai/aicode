import assert from 'node:assert/strict'
import { mkdtempDisposable, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import ts from 'typescript'
import { project } from '../src/plugins/code/project.ts'
import { typeReview } from '../src/plugins/code/probe.ts'

const shape =
  'export interface Point { x: number; title: string }\nexport type Pixel<N extends number> = { channel: N }'
const start = "import type { Point, Pixel } from './geometry'\n"
const draw = 'export type Draw = <Path extends readonly Point[]>(points: Path) => '

async function review(code: string) {
  await using root = await mkdtempDisposable(join(tmpdir(), 'aicode-tuples-'))
  const file = join(root.path, 'draw.ts')
  await writeFile(join(root.path, 'geometry.ts'), shape)
  await writeFile(file, start + code)
  const p = project(ts, root.path)
  const signal = new AbortController().signal
  try {
    await p.refresh(signal)
    const name = p.nameOf(file)
    assert.deepEqual(
      p.service.getSemanticDiagnostics(name).map((d) => d.code),
      [],
    )
    const result = typeReview(p, new Set([name]), signal)
    assert.equal(await readFile(file, 'utf8'), start + code)
    return result?.message ?? ''
  } finally {
    p.service.dispose()
  }
}

test('a generic async callback merges tuple positions through a numeric index', async () => {
  const result = await review(draw + "Promise<ReadonlyArray<Pixel<Path[number]['x']>>>")
  assert.match(result, /Draw.*tuple.*length.*number/)
  assert.match(result, /readonly \[K in keyof Path\]: Pixel<Path\[K\]\['x'\]>/)
  assert.match(result, /empty/)
  assert.match(result, /mutable/)
  assert.match(result, /arrays/)
  assert.doesNotMatch(result, /passed|TS\d{4}/)
})

test('a tuple may have the right length but share its element union at every position', async () => {
  const result = await review(draw + "{readonly [P in keyof Path]: Pixel<Path[number]['x']>}")
  assert.match(result, /Draw.*positions/)
  assert.match(result, /Pixel<Path\[P\]\['x'\]>/)
  assert.doesNotMatch(result, /length.*number/)
})

test('multiline declarations and Readonly wrappers retain their result mutability', async () => {
  const result = await review(draw + "\n  Promise<Readonly<Pixel<Path[number]['x']>[]>>")
  assert.match(result, /readonly \[K in keyof Path\]: Pixel<Path\[K\]\['x'\]>/)
})

test('a readonly string projection keeps the original property and value names', async () => {
  const result = await review(
    'interface Caption<S extends string> { text: S }\n' +
      draw +
      'Promise<readonly Caption<Path[number]["title"]>[]>',
  )
  assert.match(result, /readonly \[K in keyof Path\]: Caption<Path\[K\]\["title"\]>/)
})

test('mutable-only callbacks and plain element generics use the inputs they accept', async () => {
  const mutable = await review('export type Tags = <U extends string[]>(input: U) => U[number][]')
  assert.match(mutable, /Tags.*tuple/)
  assert.doesNotMatch(mutable, /readonly tuple/)
  const element = await review(
    "export type Paint = <E extends Point>(items: readonly E[]) => readonly Pixel<E['x']>[]",
  )
  assert.match(element, /Paint.*tuple/)
  assert.match(element, /keyof/)
})

test('correct positional results, fixed shapes and unrelated generic declarations stay quiet', async () => {
  const result = await review(
    [
      draw + "Promise<{ readonly [N in keyof Path]: Pixel<Path[N]['x']> }>",
      'export type Fixed = <T extends readonly Point[]>(p: T) => Array<Pixel<number>>',
      'export type Count = <T extends readonly Point[]>(p: T) => T["length"]',
      'export type Storage = <T>(items: T) => T[]',
      'type Internal = <U extends string[]>(input: U) => U[number][]',
    ].join('\n'),
  )
  assert.equal(result, '')
})

test('a constant projection and an uncheckable probe are not positional evidence', async () => {
  const constant = await review('type Same<T> = number\n' + draw + 'Same<Path[number]>[]')
  const collision = await review('type AICodeRow = Point\n' + draw + "Pixel<Path[number]['x']>[]")
  assert.equal(constant + collision, '')
})

test('an attempted mapping cannot discard a wrapper’s extra array elements', async () => {
  const result = await review(
    'type OptionalRows<V> = readonly (V | undefined)[]\n' +
      draw +
      "OptionalRows<Pixel<Path[number]['x']>>",
  )
  assert.equal(result, '')
})
