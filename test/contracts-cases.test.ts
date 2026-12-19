import { contracts } from '../bench/compare/contracts.ts'
import { verifier } from './fixtures/exercise.ts'

const verify = verifier(contracts)

function returnEdit(name: string, path: string, annotation: string) {
  const source = contracts.find((task) => task.name === name)!.files[path]!
  return { [path]: source.replace(/\): \w+ \{/, '): ' + annotation + ' {') }
}

verify(
  'named-guard',
  returnEdit('named-guard', 'guard.ts', 'asserts value is Named'),
  returnEdit('named-guard', 'guard.ts', 'asserts value is object'),
)

verify(
  'nullable-filter',
  returnEdit('nullable-filter', 'filter.ts', 'item is NonNullable<T>'),
  returnEdit('nullable-filter', 'filter.ts', 'item is Exclude<T, null | undefined | false>'),
)

const subscribe = `import type { Events } from './events'
export type Subscribe = <K extends keyof Events>(topic: K, listener: (...args: Events[K]) => void) => () => void
`
verify(
  'event-subscribe',
  { 'subscribe.ts': subscribe },
  { 'subscribe.ts': subscribe.replace('...args: Events[K]', '...args: Required<Events[K]>') },
)

const sink = 'export interface Sink<T> { readonly receive: (value: T) => void }'
verify('listener-variance', { 'sink.ts': sink }, { 'sink.ts': sink.replace('readonly ', '') })

const handler = `import type { Context } from './context'
export type Handler = (this: Context, text: string, attempt: number) => boolean
`
verify(
  'callback-this',
  { 'handler.ts': handler },
  { 'handler.ts': handler.replace('this: Context', 'this: { name: string }') },
)

const auth = `export type Auth =
  | { token: string; user?: never; password?: never }
  | { token?: never; user: string; password: string }
`
verify(
  'optional-config',
  { 'auth.ts': auth },
  { 'auth.ts': 'export type Auth = {token:string} | {user:string;password:string}' },
)

const facade = `export { createClient, createClient as connect } from './service'
export type { Client, Options as ClientOptions } from './service'
`
verify(
  'public-facade',
  { 'index.ts': facade },
  { 'index.ts': facade.replace('{ Client,', '{ Options, Client,') },
)

const cache = `export interface Cache<V> {
  get(key: string): V | undefined
  get<F>(key: string, fallback: F): V | F
}`
verify(
  'cache-lookup',
  { 'cache.ts': cache },
  { 'cache.ts': cache.replace('V | F', 'V | F | undefined') },
)

const step = `export type Step<T, R = void> =
  | { done: false; value: T }
  | { done: true; value: R }
`
const stream = `import type { Step } from './step'
export interface Stream<T, R = void> { next(): Step<T, R> }
`
verify(
  'stream-iterator',
  { 'step.ts': step, 'stream.ts': stream },
  { 'step.ts': step.replace('value: R', 'value: T | R') },
)

const select = `export type Select = <C extends string>(
  commands: readonly [C, ...C[]], active: NoInfer<C>
) => C`
verify(
  'command-default',
  { 'select.ts': select },
  { 'select.ts': select.replace('NoInfer<C>', 'C') },
)
