import type { Task } from '../eval/cases.ts'

// The grader checks function bodies and parameter lists independently of return annotations.
const guard = `import type { Named } from './model'
export function assertNamed(value: unknown): void {
  if (!value || typeof value !== 'object' || !('name' in value) || typeof value.name !== 'string') {
    throw new Error('Expected a named object')
  }
}
`
const filter = `export function present<T>(item: T): boolean {
  return item !== null && item !== undefined
}
`

export const contracts: Task[] = [
  {
    name: 'named-guard',
    prompt:
      'Change only the return annotation of assertNamed in guard.ts. After a successful call, narrow unknown to the exact imported Named type and retain other known fields on typed objects. The runtime validation already throws on failure. Keep model.ts unchanged.',
    files: {
      'guard.ts': guard,
      'model.ts': 'export interface Named { readonly name: string }\n',
    },
    unchanged: ['model.ts'],
    expected: { 'guard.ts': guard },
    examples: '',
    assertions: `import {assertNamed} from './guard'
import type {Named} from './model'
function parse(value: unknown) {
  assertNamed(value)
  type Parsed = Check<Equal<typeof value, Named>>
  // @ts-expect-error readonly name
  value.name = 'replacement'
  return value.name
}
function enrich(value: {id: number}) {
  assertNamed(value)
  return [value.id, value.name] as const
}
type Result = Check<Equal<ReturnType<typeof parse>, string>>
type Enriched = Check<Equal<ReturnType<typeof enrich>, readonly [number,string]>>`,
  },
  {
    name: 'nullable-filter',
    prompt:
      'Change only the return annotation of present in filter.ts into a generic type predicate. Array.filter must drop null and undefined while preserving all other members, including falsy literals. Keep list.ts unchanged.',
    files: {
      'filter.ts': filter,
      'list.ts': `import {present} from './filter'
export function compact<T>(items: readonly T[]) { return items.filter(present) }
`,
    },
    unchanged: ['list.ts'],
    expected: { 'filter.ts': filter },
    examples: '',
    assertions: `import {present} from './filter'
import {compact} from './list'
const mixed = compact([null, undefined, 0, false, '', 'ok'] as const)
const empty = compact([null, undefined])
type Mixed = Check<Equal<typeof mixed, (0 | false | '' | 'ok')[]>>
type Empty = Check<Equal<typeof empty, never[]>>
declare const input: string | null | undefined
if (present(input)) {
  type Defined = Check<Equal<typeof input, string>>
} else {
  type Missing = Check<Equal<typeof input, null | undefined>>
}`,
  },
  {
    name: 'event-subscribe',
    prompt:
      'Repair the Subscribe callable type in subscribe.ts. A known event name must contextually type the listener from its exact argument tuple, preserving optional arguments. Each subscription returns a zero-argument unsubscribe function returning void. Keep events.ts unchanged.',
    files: {
      'events.ts': `export interface Events {
  ready: []
  progress: [loaded: number, total?: number]
  fail: [code: 'io' | 'abort', detail: string]
}
`,
      'subscribe.ts': 'export type Subscribe = (topic:string, listener: () => void) => void\n',
    },
    unchanged: ['events.ts'],
    examples: '',
    assertions: `import type {Subscribe} from './subscribe'
import type {Events} from './events'
declare const on: Subscribe
const stop = on('progress', (...args) => {
  type Progress = Check<Equal<typeof args, Events['progress']>>
})
type Stop = Check<Equal<typeof stop, () => void>>
on('ready', (...args) => { type Ready = Check<Equal<typeof args, []>> })
on('fail', (code, text) => {
  type Code = Check<Equal<typeof code, 'io'|'abort'>>
  type Text = Check<Equal<typeof text, string>>
})
// @ts-expect-error unknown event
on('debug', () => {})
// @ts-expect-error total may be omitted
on('progress', (loaded: number, total: number) => {})
// @ts-expect-error fail listeners must accept aborts too
on('fail', (code: 'io') => {})
// @ts-expect-error ready never supplies a payload
on('ready', (id: string) => {})`,
  },
  {
    name: 'listener-variance',
    prompt:
      'Fix Sink<T> in sink.ts so receive is a readonly callback taking T and returning void. Under strict function checking a sink handling all jobs must be usable for uploads, while a sink handling only uploads must be rejected for general jobs. Keep jobs.ts unchanged.',
    files: {
      'sink.ts': 'export interface Sink<T> { receive(value:T):void }\n',
      'jobs.ts': `import type {Sink} from './sink'
export interface Job { id: number }
export interface Upload extends Job { bytes: number }
export function dispatch(sink: Sink<Job>, job: Job) { sink.receive(job) }
`,
    },
    unchanged: ['jobs.ts'],
    examples: '',
    assertions: `import type {Sink} from './sink'
import {dispatch, type Job, type Upload} from './jobs'
declare const general: Sink<Job>
declare const uploads: Sink<Upload>
const acceptsUploads: Sink<Upload> = general
type Callback = Check<Equal<Sink<string>['receive'], (s:string)=>void>>
// @ts-expect-error cannot dispatch arbitrary jobs to uploads only
dispatch(uploads, {id: 3})
// @ts-expect-error a consumer cannot replace the callback
general.receive = () => {}`,
  },
  {
    name: 'callback-this',
    prompt:
      'Fix Handler in handler.ts for the callback invocation in context.ts. Callbacks need an explicit Context receiver, exactly two positional arguments (text: string, attempt: number), and a boolean result. A detached call must be rejected. Leave context.ts unchanged.',
    files: {
      'handler.ts': 'export type Handler = (text:string, attempt:number) => boolean\n',
      'context.ts': `import type {Handler} from './handler'
export interface Context { name: string; retries: number }
export function run(context: Context, handler: Handler, text: string) {
  return handler.call(context, text, context.retries + 1)
}
`,
    },
    unchanged: ['context.ts'],
    examples: '',
    assertions: `import type {Handler} from './handler'
import {run, type Context} from './context'
type Receiver = Check<Equal<ThisParameterType<Handler>, Context>>
type Args = Check<Equal<Parameters<Handler>, [string, number]>>
type Result = Check<Equal<ReturnType<typeof run>, boolean>>
const handler: Handler = function (text, attempt) {
  return this.name === text && this.retries < attempt
}
// @ts-expect-error receiver is missing
handler('test', 1)
// @ts-expect-error incomplete context
handler.call({name:'x'}, 'test', 2)`,
  },
  {
    name: 'optional-config',
    prompt:
      'Fix Auth in auth.ts for the optional auth field of Connection in client.ts. If supplied, require either a string token or both string user and password. Reject mixed credentials even in previously assigned variables. Extra unrelated fields on variables are allowed. Keep client.ts unchanged.',
    files: {
      'auth.ts': 'export interface Auth { token?:string; user?:string; password?:string }\n',
      'client.ts': `import type { Auth } from './auth'
export interface Connection { host: string; auth?: Auth }
`,
    },
    unchanged: ['client.ts'],
    examples: '',
    assertions: `import type {Auth} from './auth'
import type {Connection} from './client'
const token = {token:'x', region: 'us'}
const direct: Connection = {host:'local'}
const keyed: Connection = {host:'local', auth:token}
const login: Auth = {user:'ana', password:'pass'}
const both = {...login, token:'x'}
// @ts-expect-error no mixing modes
const bad: Connection = {host:'local', auth:both}
// @ts-expect-error incomplete login
const partial: Auth = {user:'ana'}
// @ts-expect-error supplied credentials must be nonempty
const empty: Auth = {}
// @ts-expect-error tokens must be text
const wrong: Auth = {token:42}
// @ts-expect-error password must be text
const numberPassword: Auth = {user:'ana',password:42}
// @ts-expect-error user must be text
const numberUser: Auth = {user:42,password:'x'}
// @ts-expect-error do not accept a password alongside a token
const mixed: Auth = {token:'x',password:'y'}`,
  },
  {
    name: 'public-facade',
    prompt:
      'Replace the wildcard barrel in index.ts with exactly two direct named re-export statements from ./service. First re-export the runtime createClient under both createClient and connect. Then use export type to expose Client and rename Options to ClientOptions, hiding Options and all internals. Keep service.ts unchanged.',
    files: {
      'service.ts': `export interface Options { url: string }
export interface Client { close(): void }
export function createClient(options: Options): Client { return {close(){}} }
export const internalVersion = 2
`,
      'index.ts': "export * from './service'\n",
    },
    unchanged: ['service.ts'],
    expected: {
      'index.ts': `export {createClient, createClient as connect} from './service'
export type {Client, Options as ClientOptions} from './service'`,
    },
    examples: '',
    assertions: `import * as api from './index'
import type {Client, Options} from './service'
type Exports = Check<Equal<keyof typeof api, 'connect'|'createClient'>>
type Config = Check<Equal<api.ClientOptions, Options>>
type Public = Check<Equal<api.Client, Client>>
const client = api.connect({url:'local'})
type Created = Check<Equal<typeof client, Client>>
// @ts-expect-error the old type name must be hidden
type Private = api.Options`,
  },
  {
    name: 'cache-lookup',
    prompt:
      'Repair Cache<V>.get in cache.ts. With only a string key return V | undefined. With a required second fallback argument of arbitrary type F return exactly V | F, preserving literal fallback values and honoring explicit undefined. Leave counts.ts unchanged.',
    files: {
      'cache.ts': 'export interface Cache<V> { get(key:string, fallback?:V): V | undefined }\n',
      'counts.ts': `import type {Cache} from './cache'
export function read(cache: Cache<number>) {
  return [cache.get('views', 0), cache.get('views')] as const
}
`,
    },
    unchanged: ['counts.ts'],
    examples: '',
    assertions: `import type {Cache} from './cache'
import {read} from './counts'
type Counts = Check<Equal<ReturnType<typeof read>, readonly [number,number|undefined]>>
declare const users: Cache<{id:number}>
const none = users.get('me', 'guest')
const missing = users.get('me', undefined)
const absent = users.get('me', false)
declare const placeholder: {readonly pending: true}
const pending = users.get('me', placeholder)
type Guest = Check<Equal<typeof none, {id:number}|'guest'>>
type Missing = Check<Equal<typeof missing, {id:number}|undefined>>
type Absent = Check<Equal<typeof absent, {id:number}|false>>
type Pending = Check<Equal<typeof pending, {id:number}|typeof placeholder>>
// @ts-expect-error keys must be strings
users.get(1)
// @ts-expect-error keys must be strings even with a fallback
users.get(1, null)`,
  },
  {
    name: 'stream-iterator',
    prompt:
      'Update Step<T, R> in step.ts and Stream<T, R> in stream.ts. Both default R to void. A Step is exactly {done:false, value:T} or {done:true, value:R}. Stream.next() takes no arguments and returns the corresponding Step. Preserve the one-argument use in reader.ts, which must remain unchanged.',
    files: {
      'step.ts': 'export type Step<T> = {done:boolean; value:T | void}\n',
      'stream.ts': `import type {Step} from './step'
export interface Stream<T> { next(): Step<T> }
`,
      'reader.ts': `import type {Stream} from './stream'
export function read(source: Stream<string>) { return source.next() }
`,
    },
    unchanged: ['reader.ts'],
    examples: '',
    assertions: `import type {Step} from './step'
import type {Stream} from './stream'
import {read} from './reader'
type Legacy = Check<Equal<ReturnType<typeof read>, Step<string>>>
type Default = Check<Equal<Step<string>, {done:false;value:string}|{done:true;value:void}>>
type Custom = Check<Equal<Step<1 | 2, null>, {done:false;value:1|2}|{done:true;value:null}>>
declare const input: Stream<number, {count:number}>
const item = input.next()
type Next = Check<Equal<typeof item, Step<number,{count:number}>>>
if (item.done) {
  type Done = Check<Equal<typeof item.value, {count:number}>>
} else {
  type Chunk = Check<Equal<typeof item.value, number>>
}
// @ts-expect-error no positional arguments
input.next(1)`,
  },
  {
    name: 'command-default',
    prompt:
      'Fix the callable Select type in select.ts. The first argument must be a nonempty tuple of command strings, mutable or readonly. Infer the full union of names from this tuple alone, including inline literals. Restrict the second argument to that union and return the full union. Keep commands.ts unchanged.',
    files: {
      'select.ts': 'export type Select = (commands:readonly string[], active:string) => string\n',
      'commands.ts': `import type {Select} from './select'
export const select: Select = (commands, active) => active
`,
    },
    unchanged: ['commands.ts'],
    examples: '',
    assertions: `import {select} from './commands'
const names = ['build', 'test'] as const
const first = select(names, 'test')
const second = select(['serve', 'stop'], 'serve')
declare const mutable: ['sync','push','pull']
const third = select(mutable, 'push')
type First = Check<Equal<typeof first, 'build'|'test'>>
type Second = Check<Equal<typeof second, 'serve'|'stop'>>
type Third = Check<Equal<typeof third, 'sync'|'push'|'pull'>>
// @ts-expect-error the default cannot introduce a new name
select(names, 'deploy')
// @ts-expect-error inline tuple also fixes the allowed commands
select(['only'], 'other')
// @ts-expect-error no empty tuples
select([], 'empty')
declare const dynamicNames: string[]
// @ts-expect-error a dynamic array may be empty
select(dynamicNames, 'build')
// @ts-expect-error command names must be strings
select([1, 'x'], 'x')`,
  },
]
