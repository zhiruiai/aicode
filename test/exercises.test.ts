import assert from 'node:assert/strict'
import { mkdtempDisposable, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { exercises } from '../bench/compare/exercises.ts'
import { trial } from '../bench/compare/trial.ts'
import { grade } from '../bench/eval/grade.ts'
import { verifier } from './fixtures/exercise.ts'

test('the focused agent receives the broken policy but neither its syntax target nor its private tests', async () => {
  const task = exercises.find((t) => t.name === 'http-policy')!
  const requests: string[] = []
  const row = await trial(
    'focus',
    task,
    {
      model: 'fixture',
      key: 'fixture-key',
      url: 'https://fixture.invalid/v1',
    },
    async (_, init) => {
      requests.push(String(init?.body))
      return Response.json({
        choices: [{ message: { role: 'assistant', content: 'Done' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      })
    },
  )
  assert.equal(row.status, 'assertions')
  assert.equal(requests.length, 1)
  const body = requests[0]!
  assert.match(body, /429: 'backoff'/)
  assert.doesNotMatch(body, /429: 'wait'|type Policy = Check|held-out/)
})

const verify = verifier(exercises)

const policy = `export const retry = {
  400: 'stop', 404: 'stop', 408: 'backoff', 429: 'wait', 503: 'backoff'
} as const
`
verify(
  'http-policy',
  { 'policy.ts': policy },
  { 'policy.ts': policy.replace("429: 'wait'", "429: 'backoff'") },
)

test('http-policy rejects an erased declaration even with the correct static shape', async () => {
  const task = exercises.find((t) => t.name === 'http-policy')!
  await using dir = await mkdtempDisposable(join(tmpdir(), 'aicode-no-runtime-'))
  await writeFile(join(dir.path, 'client.ts'), task.files['client.ts']!)
  await writeFile(
    join(dir.path, 'policy.ts'),
    `export declare const retry: {
  readonly 400:'stop'; readonly 404:'stop'; readonly 408:'backoff';
  readonly 429:'wait'; readonly 503:'backoff'
}`,
  )
  assert.match((await grade(task, dir.path)) ?? '', /refactor/)
})

const column = 'export type Column = <T, K extends keyof T>(rows: readonly T[], key: K) => T[K][]'
verify(
  'column-values',
  { 'table.ts': column },
  { 'table.ts': column.replace('T[K][]', 'T[keyof T][]') },
)

const params = [
  'type Part<S> = S extends `:${infer K}?` ? Partial<Record<K,string>>',
  '  : S extends `:${infer K}` ? Record<K,string> : {}',
  'export type Params<P extends string> = P extends `${infer S}/${infer R}`',
  '  ? Part<S> & Params<R> : Part<P>',
].join('\n')
verify(
  'path-params',
  { 'params.ts': params, 'index.ts': "export type {Params} from './params'" },
  { 'params.ts': params.replace('Partial<Record<K,string>>', 'Record<K,string>') },
)

const decoded = `export type Decoded<R extends Record<keyof R, (text:string)=>unknown>> =
  { [K in keyof R]: Awaited<ReturnType<R[K]>> }
`
verify(
  'decode-record',
  { 'decode.ts': decoded },
  { 'decode.ts': decoded.replace('Awaited<ReturnType<R[K]>>', 'ReturnType<R[K]>') },
)

const ids = `export type UserId = string & {readonly tag:'user'}
export type OrderId = string & {readonly tag:'order'}
`
const repo = `import type {UserId,OrderId} from './ids'
export interface Store { link(order:OrderId, buyer:UserId):void }
`
verify(
  'domain-ids',
  { 'ids.ts': ids, 'store.ts': repo },
  { 'ids.ts': ids.replace("'order'", "'user'") },
)

const edges = `type Edge<F,T> = T extends PropertyKey ? {from:F;to:T} : never
export type Transition<G> = {
  [F in keyof G]: G[F] extends readonly (infer T)[] ? Edge<F,T> : never
}[keyof G]
`
verify(
  'state-transitions',
  { 'transition.ts': edges },
  { 'transition.ts': edges.replace('Edge<F,T> : never', '{from:F;to:T} : never') },
)
