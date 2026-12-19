import assert from 'node:assert/strict'
import { mkdtempDisposable, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import ts from 'typescript'
import { mappedCallback } from '../src/plugins/code/mapped-callback.ts'
import { project } from '../src/plugins/code/project.ts'
import { typeReview } from '../src/plugins/code/probe.ts'

test('mapped callback review follows instantiated signatures and uses only accessible parameter names', async () => {
  await using root = await mkdtempDisposable(join(tmpdir(), 'aicode-callbacks-'))
  await writeFile(
    join(root.path, 'labels.ts'),
    `
export interface Labels { paid: number; voided: string }
export type Notice<K extends keyof Labels = keyof Labels> = { code: K; detail: Labels[K] }
export type Generic<T> = (arg: T) => void
type N<K extends keyof Labels> = { op: K; other: Labels[K] }
export type Private<K extends keyof Labels> = (arg: N<K>) => void
`,
  )
  const file = join(root.path, 'hooks.ts')
  await writeFile(
    file,
    `
import type { Labels, Notice as N, Generic, Private } from './labels'
import type * as API from './labels'
type Handler<K extends keyof Labels> = (item: N<K>) => void
interface Callable<K extends keyof Labels> { (item: N<K>): void }
export type Hooks = { [P in keyof Labels]: Handler<P> }
type Nested = { [P in keyof Labels]: ((item: (N<P>)) => void) }
type ViaAlias = { [P in keyof Labels]: Generic<N<P>> }
type Call = { [P in keyof Labels]: Callable<P> }
type MaybeCall = { [P in keyof Labels]: (item?: N<P>) => void }
type Literal = { [P in keyof Labels]: { (item: API.Notice<P>): void } }
type Default = { [P in keyof Labels]: (item: N) => void }
type Wide = { [P in keyof Labels]: Handler<keyof Labels> }
type Hidden = { [P in keyof Labels]: Private<P> }
namespace Local {
  type N<K extends keyof Labels> = { key: K; data: Labels[K] }
  export type Callback<K extends keyof Labels> = (arg: N<K>) => void
}
type Shadowed = { [P in keyof Labels]: Local.Callback<P> }
type Overloaded = { [P in keyof Labels]: { (item: N<P>): void; (item: string): void } }
type Mixed = { [P in keyof Labels]: Handler<P> | ((value: string) => void) }
type PartialKey = { [P in keyof Labels as 'paid']: Handler<P> }
type Multiple = { [P in keyof Labels]: (x: N<P>, y: number) => void }
`,
  )
  const p = project(ts, root.path)
  const signal = new AbortController().signal
  try {
    await p.refresh(signal)
    const name = p.nameOf(file)
    assert.deepEqual(
      p.service.getSemanticDiagnostics(name).map((d) => d.code),
      [],
    )
    const program = p.service.getProgram()!
    const checker = program.getTypeChecker()
    const seen: Record<string, [string, string, boolean]> = {}
    for (const node of program.getSourceFile(name)!.statements) {
      if (!ts.isTypeAliasDeclaration(node) || !ts.isMappedTypeNode(node.type)) continue
      const found = mappedCallback(p, checker, node.type)
      if (found) seen[node.name.text] = [found.target.name.text, found.name, found.inspectParameter]
    }
    assert.deepEqual(seen, {
      Hooks: ['Notice', 'N', false],
      Nested: ['Notice', 'N', false],
      ViaAlias: ['Notice', 'N', false],
      Call: ['Notice', 'N', false],
      MaybeCall: ['Notice', 'N', false],
      Literal: ['Notice', 'API.Notice', false],
      Default: ['Notice', 'N', true],
      Wide: ['Notice', 'N', true],
    })
    const review = typeReview(p, new Set([name]), signal)
    assert.match(review?.message ?? '', /N<"paid" \| "voided">.*wider.*N<never>/)
    assert.equal(review?.candidate?.file, p.nameOf(join(root.path, 'labels.ts')))
  } finally {
    p.service.dispose()
  }
})

test('a distributed payload needs review only for callbacks accepting unrelated keys', async () => {
  await using root = await mkdtempDisposable(join(tmpdir(), 'aicode-callbacks-'))
  const source = `
interface Fields { area: number; label: string }
type Entry<K extends keyof Fields> = K extends unknown ? { key: K; value: Fields[K] } : never
type Accept<K extends keyof Fields> = { (entry: Entry<K>): void }
export type Watch = { [P in keyof Fields]: Accept<P> }
`
  const file = join(root.path, 'watch.ts')
  const p = project(ts, root.path)
  const signal = new AbortController().signal
  try {
    const name = p.nameOf(file)
    async function review(text: string) {
      await writeFile(file, text)
      await p.refresh(signal)
      assert.deepEqual(
        p.service.getSemanticDiagnostics(name).map((d) => d.code),
        [],
      )
      return typeReview(p, new Set([name]), signal)?.message ?? ''
    }
    assert.doesNotMatch(await review(source), /wider than|distribute the body/)
    assert.match(
      await review(source.replace('Accept<P>', 'Accept<keyof Fields>')),
      /Watch\["area"\].*wider/,
    )
  } finally {
    p.service.dispose()
  }
})
