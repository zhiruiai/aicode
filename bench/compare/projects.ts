import type { Task } from '../eval/cases.ts'

// Syntax targets protect small runtime transformations. The grader separately
// checks public signatures, including return annotations, with a private client.
const adapter = `import type { Row } from './records'
export function fromRow(row: Row) {
  return { id: row.id, name: row.display_name || 'anonymous' }
}
`
const service = `import type { Store } from './records'
import { fromRow } from './adapter'
export function find(store: Store, id: number) {
  const row = store.lookup(id)
  return row === null ? undefined : row
}
`
const defaults = `import type { JobOptions } from './options'
export function resolve(job: JobOptions) {
  return { queue: job.queue, retries: job.retries || 3, audit: job.audit || true }
}
`
const invoice = `import type { Wire } from './wire'
export interface Invoice { id: string; cents: number }
export function read(wire: Wire): Invoice {
  return { id: wire.id, cents: wire.cents }
}
`
const serialize = `import type { Invoice } from './invoice'
import type { Wire } from './wire'
export function write(invoice: Invoice): Wire {
  return { id: invoice.id, cents: invoice.cents }
}
`

export const projects: Task[] = [
  {
    name: 'service-adapter',
    prompt:
      'Fix the customer lookup in adapter.ts and service.ts. In fromRow change only the fallback operator so an empty display name survives. In find keep the lookup and ternary, changing only its two result expressions to return null on a miss and adapt a found row with fromRow. Preserve imports, parameters and all other statements. Use precise inferred results. Leave records.ts and client.ts unchanged.',
    files: {
      'records.ts': `export interface Row { id: number; display_name: string | null; internal: boolean }
export interface Store { lookup(id: number): Row | null }
`,
      'adapter.ts': adapter,
      'service.ts': service,
      'client.ts': `import { find } from './service'
import type { Store } from './records'
export function label(store: Store, id: number) {
  const customer = find(store, id)
  return customer === null ? 'missing' : customer.name
}
`,
    },
    unchanged: ['records.ts', 'client.ts'],
    expected: {
      'adapter.ts': adapter.replace('||', '??'),
      'service.ts': service.replace('undefined : row', 'null : fromRow(row)'),
    },
    examples: `import {find} from './service'
const result = find({lookup: () => null}, 1)
const text: string | null = result && result.name`,
    assertions: `import {fromRow} from './adapter'
import {find} from './service'
import {label} from './client'
import type {Row, Store} from './records'
type Customer = {id:number; name:string}
type Conversion = Check<Equal<typeof fromRow, (row:Row)=>Customer>>
type Lookup = Check<Equal<typeof find, (store:Store, id:number)=>Customer|null>>
type Caption = Check<Equal<ReturnType<typeof label>,string>>
declare const db: Store
// @ts-expect-error internal fields cannot reach callers
find(db,23)?.internal`,
  },
  {
    name: 'package-export',
    prompt:
      'Resolve the encoder name collisions in source/index.ts and migrate the package entry index.ts. Use exactly one direct value re-export followed by one export type per existing module specifier, preserving module order. At the inner level expose each encode and Options under format-specific names encodeCsv, CsvOptions, encodeJson and JsonOptions. At the root forward those four names and retain encode as an alias for encodeCsv. Hide debug and unqualified Options. Leave both codecs and client.ts unchanged.',
    files: {
      'source/csv.ts': `export interface Options { separator: ',' | ';' }
export const debug = 'csv'
export function encode(cells: readonly string[], options: Options) {
  return cells.join(options.separator)
}
`,
      'source/json.ts': `export interface Options { indent: number }
export function encode(value: object, options: Options) {
  return JSON.stringify(value, null, options.indent)
}
`,
      'source/index.ts': "export * from './csv'\nexport * from './json'\n",
      'index.ts': "export { encode } from './source/index'\n",
      'client.ts': `import { encode, encodeJson, type JsonOptions } from './index'
export function preview(options: JsonOptions) {
  return [encode(['name','count'], {separator:','}), encodeJson({count:2}, options)]
}
`,
    },
    unchanged: ['source/csv.ts', 'source/json.ts', 'client.ts'],
    expected: {
      'source/index.ts': `export { encode as encodeCsv } from './csv'
export type { Options as CsvOptions } from './csv'
export { encode as encodeJson } from './json'
export type { Options as JsonOptions } from './json'`,
      'index.ts': `export { encodeCsv, encodeCsv as encode, encodeJson } from './source/index'
export type { CsvOptions, JsonOptions } from './source/index'`,
    },
    examples: `import {encodeCsv, type CsvOptions} from './index'
const options: CsvOptions = {separator:';'}
const row: string = encodeCsv(['sun','moon'], options)`,
    assertions: `import * as api from './index'
import * as codecs from './source/index'
import type * as csv from './source/csv'
import type * as json from './source/json'
type Inner = Check<Equal<keyof typeof codecs, 'encodeCsv'|'encodeJson'>>
type Outer = Check<Equal<keyof typeof api,'encode'|'encodeCsv'|'encodeJson'>>
type Formats = Check<Equal<[api.CsvOptions,api.JsonOptions,codecs.CsvOptions,codecs.JsonOptions],
  [csv.Options,json.Options,csv.Options,json.Options]>>
type Functions = Check<Equal<[typeof api.encode,typeof api.encodeCsv,typeof api.encodeJson],
  [typeof csv.encode,typeof csv.encode,typeof json.encode]>>
// @ts-expect-error the old ambiguous type must stay private
type Old = api.Options
// @ts-expect-error format options cannot cross over
api.encodeJson({}, {separator:','})`,
  },
  {
    name: 'job-options',
    prompt:
      'Update the worker configuration in options.ts and defaults.ts. Keep the options module type-only. Keep JobOptions limited to the same three readonly fields, with queue required and both override fields optional. In resolve change only the two fallback operators, retaining defaults while preserving explicit zero retries and disabled auditing. Return the complete mutable settings with exact primitive types. Keep client.ts unchanged.',
    files: {
      'options.ts':
        'export interface JobOptions { readonly queue: string; readonly retries: number; readonly audit: boolean }\n',
      'defaults.ts': defaults,
      'client.ts': `import {resolve} from './defaults'
export function jobs(queue: string) {
  return [resolve({queue}), resolve({queue, retries:0, audit:false})]
}
`,
    },
    unchanged: ['client.ts'],
    expected: { 'defaults.ts': defaults.replaceAll('||', '??') },
    examples: `import {resolve} from './defaults'
const retries: number = resolve({queue:'metrics',audit:true}).retries`,
    assertions: `import {resolve} from './defaults'
import {jobs} from './client'
import type {JobOptions} from './options'
type TypeOnly = Check<Equal<keyof typeof import('./options'),never>>
type Inputs = Check<Equal<JobOptions,{readonly queue:string; readonly retries?:number; readonly audit?:boolean}>>
type Settings = {queue:string;retries:number;audit:boolean}
type Resolve = Check<Equal<typeof resolve,(input:JobOptions)=>Settings>>
type List = Check<Equal<ReturnType<typeof jobs>, Settings[]>>
// @ts-expect-error queue is mandatory
resolve({retries:0})
// @ts-expect-error retries are numeric
resolve({queue:'logs',retries:'0'})`,
  },
  {
    name: 'async-state',
    prompt:
      'Fix the asynchronous read API in state.ts and port.ts. State<T,E> must be a discriminated union of three mutable shapes. Only done has data of type T, only error has cause of type E, and loading has just phase. Loader<T,E> has two parameterless methods. current returns any of those states and reload returns a Promise of only the terminal states. Both types default E to Error and must preserve custom errors. Keep both modules type-only and client.ts unchanged.',
    files: {
      'state.ts': `export type State<T,E = Error> = {
  phase: 'loading' | 'done' | 'error'
  data?: T
  cause?: E
}
`,
      'port.ts': `import type { State } from './state'
export interface Loader<T,E = Error> {
  current(): State<T>
  reload(): Promise<State<T>>
}
`,
      'client.ts': `import type {Loader} from './port'
export function caption(port: Loader<string,{code:number}>) {
  return port.reload().then(state =>
    state.phase === 'done' ? state.data : state.cause.code.toFixed()
  )
}
`,
    },
    unchanged: ['client.ts'],
    examples: `import type {Loader} from './port'
declare const port: Loader<number>
const item = port.current()
if (item.phase === 'error') { const reason: string = item.cause.message }`,
    assertions: `import type {Loader} from './port'
import type {State} from './state'
import {caption} from './client'
type TypeOnly = Check<Equal<keyof typeof import('./state') | keyof typeof import('./port'),never>>
type Settled<T,E> = {phase:'done';data:T}|{phase:'error';cause:E}
type All<T,E> = {phase:'loading'}|Settled<T,E>
type Default = Check<Equal<State<boolean>,All<boolean,Error>>>
type Custom = Check<Equal<State<1|2,null>,All<1|2,null>>>
type Expected<T,E> = {current():All<T,E>;reload():Promise<Settled<T,E>>}
type Port = Check<Equal<Loader<1|2,null>,Expected<1|2,null>>>
type DefaultPort = Check<Equal<Loader<string>,Expected<string,Error>>>
type Caption = Check<Equal<ReturnType<typeof caption>,Promise<string>>>
// @ts-expect-error pending states have no data
const invalid: State<number> = {phase:'loading',data:1}`,
  },
  {
    name: 'invoice-rename',
    prompt:
      'Rename the internal Invoice property cents to amountCents across invoice.ts and serialize.ts. Only rename this property declaration and its direct uses, preserving field mapping, signatures, imports and all other syntax. Keep the external Wire key cents and the legacy return shape. Leave wire.ts and client.ts unchanged.',
    files: {
      'wire.ts': 'export interface Wire { id: string; cents: number }\n',
      'invoice.ts': invoice,
      'serialize.ts': serialize,
      'client.ts': `import { read } from './invoice'
import { write } from './serialize'
import type { Wire } from './wire'
export function publish(input: Wire) {
  const bill = read(input)
  return { total: bill.amountCents, record: write(bill) }
}
`,
    },
    unchanged: ['wire.ts', 'client.ts'],
    expected: {
      'invoice.ts': invoice.replaceAll('cents:', 'amountCents:'),
      'serialize.ts': serialize.replace('invoice.cents', 'invoice.amountCents'),
    },
    examples: `import {read} from './invoice'
const amount: number = read({id:'A',cents:123}).amountCents`,
    assertions: `import {read,type Invoice} from './invoice'
import {write} from './serialize'
import {publish} from './client'
import type {Wire} from './wire'
type Model = Check<Equal<Invoice,{id:string;amountCents:number}>>
type Reader = Check<Equal<typeof read,(input:Wire)=>Invoice>>
type Writer = Check<Equal<typeof write,(input:Invoice)=>Wire>>
type Output = Check<Equal<ReturnType<typeof publish>,{total:number;record:Wire}>>
// @ts-expect-error wire keys are not accepted internally
write({id:'x',cents:1})`,
  },
  {
    name: 'event-router',
    prompt:
      'Repair the type-only router contracts in events.ts and listeners.ts. Preserve the existing Message generic constraint and default. Produce a distinct mutable name/body member per selected channel, keeping body required even for undefined. Listeners must require exactly one function property per channel. Each callback accepts its own full Message and returns void. Leave channels.ts and client.ts unchanged.',
    files: {
      'channels.ts': `export interface Channels {
  readonly opened: {id:number}
  readonly closed: {reason:string}
  readonly tick: undefined
}
`,
      'events.ts': `import type {Channels} from './channels'
export type Message<K extends keyof Channels = keyof Channels> = { name: K; body: Channels[K] }
`,
      'listeners.ts': `import type {Channels} from './channels'
import type {Message} from './events'
export type Listeners = { [K in keyof Channels]?: (event: Message) => void }
`,
      'client.ts': `import type {Listeners} from './listeners'
export const listeners: Listeners = {
  opened(event) { event.body.id.toFixed() },
  closed(event) { event.body.reason.toUpperCase() },
  tick(event) { const marker: undefined = event.body },
}
`,
    },
    unchanged: ['channels.ts', 'client.ts'],
    examples: `import {listeners} from './client'
listeners.tick({name:'tick',body:undefined})`,
    assertions: `import type {Message} from './events'
import type {Listeners} from './listeners'
type TypeOnly = Check<Equal<keyof typeof import('./events') | keyof typeof import('./listeners'),never>>
type Open = {name:'opened';body:{id:number}}
type Close = {name:'closed';body:{reason:string}}
type Tick = {name:'tick';body:undefined}
type Full = Check<Equal<Message, Open|Close|Tick>>
type Part = Check<Equal<Message<'tick'|'opened'>,Open|Tick>>
type Empty = Check<Equal<Message<never>,never>>
type Keys = Check<Equal<keyof Listeners,'opened'|'closed'|'tick'>>
type Functions = Check<Equal<[Listeners['opened'],Listeners['closed'],Listeners['tick']],
  [(e:Open)=>void,(e:Close)=>void,(e:Tick)=>void]>>
// @ts-expect-error unknown channels cannot be selected
type Missing = Message<'removed'>
// @ts-expect-error every channel must be handled
const partial: Listeners = {opened:()=>{},closed:()=>{}}`,
  },
]
