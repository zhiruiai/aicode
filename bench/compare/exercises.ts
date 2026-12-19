import type { Task } from '../eval/cases.ts'

const policy =
  "export const retry = {400: 'stop', 404: 'stop', 408: 'backoff', 429: 'backoff', 503: 'backoff'}"

// These synthetic projects are evaluated by compiling a separate client.
// They measure static contracts only. No submitted code is executed.
export const exercises: Task[] = [
  {
    name: 'http-policy',
    prompt:
      'Fix the exported retry table in policy.ts. Use exactly the numeric Status keys, with readonly literal values. Map 400 and 404 to stop, 408 and 503 to backoff, and 429 to wait. Keep the single exported object literal in the original key order, changing only wrong values and adding as const. Keep client.ts unchanged.',
    files: {
      'policy.ts': policy + '\n',
      'client.ts': `import { retry } from './policy'
export type Status = 400 | 404 | 408 | 429 | 503
export function action(code: Status) { return retry[code] }
`,
    },
    unchanged: ['client.ts'],
    // Type equality alone would also accept an erased declaration.
    expected: { 'policy.ts': policy.replace("429: 'backoff'", "429: 'wait'") + ' as const' },
    examples: '',
    assertions: `import { retry } from './policy'
import { action, type Status } from './client'
type Keys = Check<Equal<keyof typeof retry, Status>>
type Policy = Check<Equal<typeof retry, {
  readonly 400:'stop'; readonly 404:'stop'; readonly 408:'backoff';
  readonly 429:'wait'; readonly 503:'backoff'
}>>
type Action = Check<Equal<ReturnType<typeof action>, 'stop' | 'wait' | 'backoff'>>`,
  },
  {
    name: 'column-values',
    prompt:
      'Fix the generic callable type Column in table.ts used by the map implementation in report.ts. Accept mutable or readonly rows of any record type and only its known keys, including numeric keys. Return a mutable array of precisely the selected column type, retaining undefined for optional fields. Leave report.ts unchanged.',
    files: {
      'table.ts': 'export type Column = <T>(rows: T[], key: keyof T) => T[keyof T][]\n',
      'report.ts': `import type {Column} from './table'
export const column: Column = (rows, key) => rows.map(row => row[key])
export function names(rows: readonly {id:number; name:string}[]) {
  return column(rows, 'name')
}
`,
    },
    unchanged: ['report.ts'],
    examples: '',
    assertions: `import {column,names} from './report'
type Names = Check<Equal<ReturnType<typeof names>, string[]>>
declare const rows: {readonly 7: boolean; price?: number; label:string}[]
const flags = column(rows, 7)
const prices = column(rows, 'price')
type Flags = Check<Equal<typeof flags, boolean[]>>
type Prices = Check<Equal<typeof prices, (number | undefined)[]>>
// @ts-expect-error missing key
column(rows, 'total')`,
  },
  {
    name: 'path-params',
    prompt:
      'Implement Params<Path extends string> in params.ts and re-export it from index.ts. For a slash-separated literal path with distinct placeholders, :name is a required string property and :name? an optional string property. Ignore static segments, returning {} if no placeholders exist. Keep links.ts unchanged.',
    files: {
      'params.ts': 'export type Params<Path extends string> = Record<string,string>\n',
      'index.ts': 'export {}\n',
      'links.ts': `import type {Params} from './index'
export type UserLink = Params<'/people/:id'>
`,
    },
    unchanged: ['links.ts'],
    examples: '',
    assertions: `import type {Params} from './index'
import type {Params as Internal} from './params'
import type {UserLink} from './links'
type Fields<T> = {[K in keyof T]: T[K]}
type Path = '/org/:team/books/:slug?/:lang?'
type Expected = {team:string; slug?:string; lang?:string}
type Public = Check<Equal<Fields<Params<Path>>, Expected>>
type Direct = Check<Equal<Fields<Internal<Path>>, Expected>>
type Basic = Check<Equal<Fields<UserLink>, {id:string}>>
type Static = Check<Equal<Fields<Params<'/docs/v1.0'>>, {}>>
type Relative = Check<Equal<Fields<Params<':folder?/new/:file'>>, {folder?:string; file:string}>>
// @ts-expect-error paths must be strings
type BadPath = Params<17>`,
  },
  {
    name: 'decode-record',
    prompt:
      'Fix Decoded<R> in decode.ts for registries of required decoder functions callable with one string argument. Accept interfaces with named fields. Map each key to its fully awaited return type, preserving readonly. Reject invalid registries at type instantiation. Leave settings.ts unchanged.',
    files: {
      'decode.ts': 'export type Decoded<R> = { [K in keyof R]: unknown }\n',
      'settings.ts': `import type {Decoded} from './decode'
export interface Parsers {
  readonly port: (raw: string) => number
  mode: (raw: string) => Promise<'dev'|'prod'>
}
export type Settings = Decoded<Parsers>
`,
    },
    unchanged: ['settings.ts'],
    examples: '',
    assertions: `import type {Decoded} from './decode'
import type {Settings} from './settings'
type Fields = Check<Equal<Settings, {readonly port:number; mode:'dev'|'prod'}>>
type Other = Decoded<{value:(s:string)=>Promise<PromiseLike<boolean>> | null}>
type Nested = Check<Equal<Other,{value:boolean|null}>>
type Empty = Check<Equal<Decoded<{}>, {}>>
// @ts-expect-error all entries must be functions
type BadValue = Decoded<{bad: string}>
// @ts-expect-error a numeric argument cannot accept unparsed text
type BadInput = Decoded<{bad: (x:number)=>number}>
// @ts-expect-error registries must have required decoders
type Optional = Decoded<{missing?: (s:string)=>number}>
// @ts-expect-error one string argument must suffice
type Arity = Decoded<{extra: (s:string,n:number)=>number}>`,
  },
  {
    name: 'domain-ids',
    prompt:
      'Make UserId and OrderId in ids.ts distinct branded string types. Both must be usable as strings, but raw strings and the other ID type must not substitute for either. In store.ts update Store.link to take an OrderId first and a UserId second and return void. Keep checkout.ts unchanged.',
    files: {
      'ids.ts': 'export type UserId = string\nexport type OrderId = string\n',
      'store.ts': 'export interface Store { link(order:string, buyer:string):void }\n',
      'checkout.ts': `import type {UserId,OrderId} from './ids'
import type {Store} from './store'
export function userId(raw:string) { return raw as UserId }
export function orderId(raw:string) { return raw as OrderId }
export function buy(store:Store, order:string, buyer:string) {
  store.link(orderId(order),userId(buyer))
}
`,
    },
    unchanged: ['checkout.ts'],
    examples: '',
    assertions: `import type {UserId,OrderId} from './ids'
import type {Store} from './store'
import {userId,orderId} from './checkout'
declare const store: Store
const user = userId('23')
const order = orderId('77')
const values: string[] = [user,order]
type Args = Check<Equal<Parameters<Store['link']>,[OrderId,UserId]>>
type Result = Check<Equal<ReturnType<Store['link']>,void>>
// @ts-expect-error orders cannot stand in for users
store.link(order, order)
// @ts-expect-error users cannot stand in for orders
store.link(user, user)
// @ts-expect-error unbranded strings are not orders
store.link('hello', user)
// @ts-expect-error unbranded strings are not users
store.link(order, 'buyer')`,
  },
  {
    name: 'state-transitions',
    prompt:
      'Fix Transition<G> in transition.ts. G is a graph of state names mapped to tuples of destination names. Support both readonly and mutable tuples. Produce one distinct union member {from: F, to: T} per directed edge, without readonly properties. A terminal state has no outgoing edges. Empty graphs yield never. Leave workflow.ts unchanged.',
    files: {
      'transition.ts': 'export type Transition<G> = {from:keyof G; to:keyof G}\n',
      'workflow.ts': `import type {Transition} from './transition'
const graph = {
  draft: ['review','discarded'], review: ['published'], published: [], discarded: []
} as const
export type Change = Transition<typeof graph>
`,
    },
    unchanged: ['workflow.ts'],
    examples: '',
    assertions: `import type {Transition} from './transition'
import type {Change} from './workflow'
type Edges = Check<Equal<Change,
  {from:'draft';to:'review'} | {from:'draft';to:'discarded'} | {from:'review';to:'published'}
>>
type Loop = Check<Equal<Transition<{open:['open','closed'];closed:[]}>,
  {from:'open';to:'open'} | {from:'open';to:'closed'}
>>
type Terminal = Check<Equal<Transition<{end:readonly []}>,never>>
type Empty = Check<Equal<Transition<{}>,never>>
// @ts-expect-error review cannot immediately return to draft
const illegal: Change = {from:'review',to:'draft'}`,
  },
]
