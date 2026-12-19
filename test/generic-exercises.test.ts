import assert from 'node:assert/strict'
import test from 'node:test'
import { generics } from '../bench/compare/generics.ts'
import { navigation } from '../bench/compare/navigation.ts'
import { projects } from '../bench/compare/projects.ts'
import { projectVerifier } from './fixtures/project.ts'

test('the generic suite reuses the exact two historical tasks and adds two distinct projects', () => {
  const [router, receipts, search, report] = generics
  assert.equal(generics.length, 4)
  assert.equal(
    router,
    projects.find((t) => t.name === 'event-router'),
  )
  assert.equal(
    receipts,
    navigation.find((t) => t.name === 'batch-receipts'),
  )
  assert.match(search!.prompt, /filters\.ts.*rules\.ts/)
  assert.doesNotMatch(report!.prompt, /\.ts\b|source\//)
  assert.equal(report!.repoMap, true)
})

const verify = projectVerifier(generics, 4, 8)

verify(
  'search-facets',
  {
    'filters.ts': `export type Filter<M,K extends keyof M = keyof M> = {
  [P in K]: {field:P;op:'is';value:M[P]}
    | (M[P] extends number ? {field:P;op:'between';value:readonly [number,number]} : never)
}[K]`,
    'rules.ts': `import type {Filter} from './filters'
export type Rules<M> = { -readonly [K in keyof M]: (test:Filter<M,K>)=>boolean }`,
  },
  ['rules.ts', 'test:Filter<M,K>', 'test:any'],
  undefined,
  ['filters.ts', 'M[P] extends number', 'M[P] extends unknown'],
  ['filters.ts', 'readonly [number,number]', '[number,number]'],
  ['rules.ts', 'Filter<M,K>', 'Filter<M>'],
)

verify(
  'report-columns',
  {
    'source/shape.ts': `export type Cells<R,K extends readonly (keyof R)[]> =
  { readonly [I in keyof K]: R[K[I]] }`,
    'source/project.ts': `import type {Cells} from './shape'
export type Project = <R,K extends readonly (keyof R)[]>(row:R, keys:K)=>Cells<R,K>`,
  },
  ['source/project.ts', '=>Cells<R,K>', '=>any'],
  undefined,
  ['source/shape.ts', 'R[K[I]]', 'R[K[number]]'],
  ['source/shape.ts', 'R[K[I]]', 'NonNullable<R[K[I]]>'],
  ['source/project.ts', 'keys:K', 'keys:K, limit?: number'],
)
