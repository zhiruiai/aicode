export interface Task {
  name: string
  prompt: string
  files: Record<string, string>
  /** Exercise symbol-based discovery in the current focused SDK. */
  repoMap?: boolean
  unchanged?: string[]
  examples: string
  assertions: string
  /** For a syntax-preserving refactor, reference edits never enter the workspace. */
  expected?: Record<string, string>
}

export const original: Task[] = [
  {
    name: 'tuple-index',
    prompt:
      'Fix IndexOf in tuple.ts. Find the first zero-based exact type match in a finite tuple (including readonly), or -1. A subtype is not an exact match.',
    files: {
      'tuple.ts': `export type IndexOf<T extends readonly unknown[], Needle> =
  T extends [infer Head, ...infer Rest]
    ? Head extends Needle ? 0 : IndexOf<Rest, Needle>
    : -1
`,
    },
    examples: `import type { IndexOf } from './tuple'
const end: IndexOf<readonly ['a', 'b', 'c'], 'c'> = 2
const absent: IndexOf<[true, 3], boolean> = -1
const broad: IndexOf<['a', 'b', string], string> = 2
const bottom: IndexOf<[boolean, never, string], never> = 1
const combined: IndexOf<[false, false | 8], false | 8> = 1
// The inferred result must be a single index, not a wider union containing the index.
declare function position<T extends readonly unknown[], U>(): IndexOf<T,U>
const single: 1 = position<['run', 'run' | 'stop'], 'run' | 'stop'>()
const subtype: -1 = position<[42, 'word'], number>()
const first: 0 = position<readonly [true, false, true], true>()
// @ts-expect-error first match wins
const later: IndexOf<[3, 4, 3], 3> = 2
`,
    assertions: `import type { IndexOf } from './tuple'
type Empty = Check<Equal<IndexOf<[], 1>, -1>>
type Absent = Check<Equal<IndexOf<[2, 3], 1>, -1>>
type First = Check<Equal<IndexOf<readonly [0, 'x', 1, 'x'], 'x'>, 1>>
type Exact = Check<Equal<IndexOf<['x', 0, string], string>, 2>>
type Union = Check<Equal<IndexOf<[1, 1 | 2], 1 | 2>, 1>>
type Never = Check<Equal<IndexOf<[never, 1], never>, 0>>`,
  },
  {
    name: 'request-union',
    prompt:
      'Replace Request in protocol.ts with a discriminated union generic over a route map M, defaulting to Routes. Use { route: K } for exactly void and { route: K, payload: M[K] } for all other values, including undefined. Re-export both types in index.ts. Keep routes.ts unchanged.',
    files: {
      'routes.ts': 'export interface Routes { ping: void; open: { path: string } }\n',
      'protocol.ts': `import type { Routes } from './routes'
export type Request = { route: keyof Routes; payload?: unknown }
`,
      'index.ts': "export type { Routes } from './routes'\n",
    },
    unchanged: ['routes.ts'],
    examples: `import type { Request } from './index'
type Job = Request<{sync: void, echo: undefined, save: string, retry: void | boolean}>
const sync: Job = {route:'sync'}
const echo: Job = {route:'echo',payload:undefined}
const retry: Job = {route:'retry',payload:true}
// @ts-expect-error echo requires an explicit payload
const badEcho: Job = {route:'echo'}
// @ts-expect-error no payload allowed
const badSync: Job = {route:'sync',payload:undefined}
// @ts-expect-error a union with void is not exactly void
const badRetry: Job = {route:'retry'}
`,
    assertions: `import type { Request, Routes } from './index'
import type { Request as Direct } from './protocol'
type Original = Check<Equal<Routes, { ping: void; open: { path: string } }>>
type Default = Check<Equal<Request, { route: 'ping' } | { route: 'open'; payload: { path: string } }>>
type Custom = { a: null; b: undefined; c: void; d: 1 | 2; e: void | number }
type Expected = { route: 'a'; payload: null } | { route: 'b'; payload: undefined }
              | { route: 'c' } | { route: 'd'; payload: 1 | 2 }
              | { route: 'e'; payload: void | number }
type Public = Check<Equal<Request<Custom>, Expected>>
type Internal = Check<Equal<Direct<Custom>, Expected>>
type Empty = Check<Equal<Request<{}>, never>>`,
  },
]

export const projects: Task[] = [
  {
    name: 'event-map',
    prompt:
      'Preserve the existing EventMap declaration in domain.ts. Implement the public EventBus<E> declaration in bus.ts with a default of EventMap. Make on and emit key-specific, with correct payloads and a disposer from on. Export both types from index.ts. Keep domain.ts and consumer.ts unchanged.',
    files: {
      'domain.ts': "export type EventMap = { added: {id: number}; status: 'offline' | 'ready' }\n",
      'bus.ts':
        'export interface EventBus { on(event:string, cb:(data:unknown)=>void):void; emit(event:string,data:unknown):void }\n',
      'index.ts': "export type { EventBus } from './bus'\n",
      'consumer.ts':
        "import type { EventBus } from './index'\ndeclare const events:EventBus\nconst stop = events.on('added', data => data.id.toFixed(2))\nstop()\n",
    },
    unchanged: ['domain.ts', 'consumer.ts'],
    examples: `import type {EventMap, EventBus} from './index'
declare const bus: EventBus<EventMap>
bus.emit('status', 'ready')
// @ts-expect-error only declared status values
bus.emit('status', 'loading')
const unsubscribe: () => void = bus.on('added', row => row.id.toString())
`,
    assertions: `import type {EventBus,EventMap} from './index'
declare const custom: EventBus<{open:string, close:number}>
custom.on('close', n=>n.toFixed())
custom.emit('open','x')
// @ts-expect-error reject wrong payload
custom.emit('close','x')
// @ts-expect-error reject unknown keys
custom.emit('foo',1)
// @ts-expect-error reject bad listener
custom.on('open',(v:number)=>{})
declare const bus: EventBus<EventMap>
const close=bus.on('status',status=>{type S=Check<Equal<typeof status, 'offline'|'ready'>>})
type Stop=Check<Equal<typeof close,()=>void>>`,
  },
  {
    name: 'paginated-api',
    prompt:
      'Fix client.ts to model a paginated API. Page<T> must be exactly { readonly items: readonly T[]; readonly next: string | null }. Client<T> must have load(cursor?: string): Promise<Page<T>>. Define Page in page.ts. Re-export Page and Client from index.ts. Do not change consumer.ts.',
    files: {
      'page.ts': 'export type Page = { items: unknown[]; next?: string }\n',
      'client.ts':
        "import type { Page } from './page'\nexport interface Client {load(cursor: string): Page}\n",
      'index.ts': "export type { Client } from './client'\n",
      'consumer.ts':
        "import type { Client } from './index'\nexport async function first(api: Client<number>) { return (await api.load()).items[0]?.toFixed(2) }\n",
    },
    unchanged: ['consumer.ts'],
    examples: `import type {Client, Page} from './index'
declare const service: Client<boolean>
const start: Promise<Page<boolean>> = service.load()
const more: Promise<Page<boolean>> = service.load('b')
declare const page: Page<boolean>
// @ts-expect-error immutable items
page.items.push(false)
// @ts-expect-error immutable cursor
page.next = null
`,
    assertions: `import type {Client,Page} from './index'
import type {Page as Internal} from './page'
type P = Check<Equal<Page<number>,{readonly items:readonly number[];readonly next:string|null}>>
type Exported = Check<Equal<Page<'a'>,Internal<'a'>>>
declare const api:Client<'abc'>
type Params = Check<Equal<Parameters<typeof api.load>,[cursor?:string]>>
type Result = Check<Equal<ReturnType<typeof api.load>,Promise<Page<'abc'>>>>
// @ts-expect-error cursor must be a string
api.load(false)`,
  },
]
