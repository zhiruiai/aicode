import type { Task } from './cases.ts'

function inventory(name: string) {
  return {
    'inventory.ts': `export interface Stock { onHand: number; reserved: number }
export function ${name}(item: Stock) {
  return Math.max(0, item.onHand - item.reserved)
}
`,
    'index.ts': `export { ${name} } from './inventory'
export type { Stock } from './inventory'
`,
    'cart.ts': `import { ${name}, type Stock } from './index'
export function canOrder(item: Stock, units: number) {
  return units > 0 && units <= ${name}(item)
}
`,
    'shipping.ts': `import { ${name} as inStock, type Stock } from './inventory'
export function backorder(item: Stock, units: number) {
  return Math.max(0, units - inStock(item))
}
`,
    'report.ts': `import * as inventory from './inventory'
import { available } from './calendar'
export function report(item: inventory.Stock, weekday: number) {
  return { available: available(weekday), units: inventory.${name}(item), label: 'available' }
}
`,
    'calendar.ts': `export function available(weekday: number) {
  return weekday >= 1 && weekday <= 5
}
`,
  }
}

function deliveries(migrated: boolean) {
  const send = (extra?: string) =>
    migrated
      ? `send({ channel: topic, payload: body${extra ? ', retries: ' + extra : ''} })`
      : `send(topic, body${extra ? ', ' + extra : ''})`
  return {
    'notify.ts': `import type { Transport } from './index'
export function notify(bus: Transport, topic: string, body: string) {
  return bus.${send()}
}
`,
    'retry.ts': `import type { Transport as Queue } from './transport'
export function retry(queue: Queue, topic: string, body: string, count: number) {
  return queue.${send('count')}
}
`,
    'audit.ts': `import type { Logger } from './logger'
import type { Transport } from './index'
export function audit(bus: Transport, log: Logger, topic: string, body: string) {
  log.send(topic, body)
  return bus.${send('0')}
}
`,
  }
}

function directoryUsers(migrated: boolean) {
  const fn = migrated ? 'async function' : 'function'
  const wait = migrated ? 'await ' : ''
  return {
    'owner.ts': `import type { Directory } from './directory'
export ${fn} owner(dir: Directory, id: string) {
  const account = ${wait}dir.lookup(id)
  return account?.name ?? 'anonymous'
}
`,
    'policy.ts': `import type { Directory } from './directory'
import { owner } from './owner'
export ${fn} canEdit(dir: Directory, id: string, actor: string) {
  const name = ${wait}owner(dir, id)
  return name !== 'anonymous' && name === actor
}
`,
    'route.ts': `import type { Directory } from './directory'
import { canEdit } from './policy'
export ${fn} action(dir: Directory, id: string, actor: string) {
  const allowed = ${wait}canEdit(dir, id, actor)
  return allowed ? 'write ' + id : 'read ' + id
}
`,
    'summary.ts': `import type { Directory } from './directory'
import type { LocalCache } from './cache'
import { owner as resolveOwner } from './owner'
export ${fn} summary(dir: Directory, cache: LocalCache, id: string) {
  const cached = cache.lookup(id)
  const name = ${wait}resolveOwner(dir, id)
  return cached ?? name
}
`,
  }
}

export const refactor: Task[] = [
  {
    name: 'rename-export',
    prompt:
      'Rename the inventory.ts function available to sellableUnits throughout the project, including its public re-export and direct and indirect callers. Remove the old inventory export. Rename only the affected identifiers, preserving local aliases, all logic, strings, object keys, and the unrelated calendar function. Do not edit calendar.ts.',
    files: inventory('available'),
    unchanged: ['calendar.ts'],
    examples: `import { sellableUnits } from './index'
import { report } from './report'
const item = { onHand: 9, reserved: 3 }
const count: number = sellableUnits(item)
const row: { available: boolean; units: number } = report(item, 2)
`,
    assertions: `import { sellableUnits, type Stock } from './index'
import { backorder } from './shipping'
import { canOrder } from './cart'
import { report } from './report'
type hiddenRename = Check<Equal<keyof typeof import('./inventory'), 'sellableUnits'>>
type Surface = Check<Equal<keyof typeof import('./index'), 'sellableUnits'>>
type Counter = Check<Equal<typeof sellableUnits, (s: Stock) => number>>
type Summary = Check<Equal<ReturnType<typeof report>, {available:boolean; units:number; label:string}>>
type Order = Check<Equal<typeof canOrder, (s: Stock, n: number) => boolean>>
type Shipping = Check<Equal<typeof backorder, (s: Stock, n: number) => number>>`,
    expected: inventory('sellableUnits'),
  },
  {
    name: 'migrate-delivery',
    prompt:
      'Migrate Transport.send in transport.ts from positional parameters to one required Delivery object and keep Promise<string>. Export Delivery with exactly these readonly fields: channel: string, payload: string, retries?: number. Re-export both types from index.ts. Replace the arguments at each Transport call with an inline object. Map topic to channel, body to payload, and the original third argument to retries if present, including zero. Omit retries when absent. Keep all other caller code unchanged, including the unrelated Logger.send calls. Leave logger.ts untouched.',
    files: {
      'transport.ts': `export interface Transport {
  send(topic: string, body: string, retries?: number): Promise<string>
}
`,
      'index.ts': "export type { Transport } from './transport'\n",
      'logger.ts': 'export interface Logger { send(topic: string, body: string): void }\n',
      ...deliveries(false),
    },
    unchanged: ['logger.ts'],
    examples: `import type { Delivery, Transport } from './index'
declare const queue: Transport
const job: Delivery = { channel: 'orders', payload: 'created' }
const result: Promise<string> = queue.send(job)
queue.send({ channel: 'orders', payload: 'retry', retries: 0 })
// @ts-expect-error positional calls have been removed
queue.send('orders', 'created')
// @ts-expect-error an enqueued delivery is immutable
job.retries = 3
`,
    assertions: `import type { Delivery, Transport } from './index'
import type { Delivery as Core, Transport as CoreBus } from './transport'
import type { Logger } from './logger'
import { notify } from './notify'
import { retry } from './retry'
import { audit } from './audit'
type Request = { readonly channel: string; readonly payload: string; readonly retries?: number }
type Public = Check<Equal<Delivery, Request>>
type Internal = Check<Equal<Core, Request>>
type Signature = Check<Equal<Transport['send'], (input:Request) => Promise<string>>>
type Direct = Check<Equal<CoreBus['send'], Transport['send']>>
type Notify = Check<Equal<typeof notify,(b:Transport,t:string,p:string)=>Promise<string>>>
type Retry = Check<Equal<typeof retry,(b:Transport,t:string,p:string,n:number)=>Promise<string>>>
type Audit = Check<Equal<typeof audit,(b:Transport,l:Logger,t:string,p:string)=>Promise<string>>>
declare const queue: CoreBus
// @ts-expect-error the old three-argument signature is also forbidden
queue.send('a','b',2)
// @ts-expect-error a delivery needs its payload
queue.send({channel:'updates'})`,
    expected: deliveries(true),
  },
  {
    name: 'async-directory',
    prompt:
      'Directory.lookup in directory.ts is moving from a synchronous result to Promise<Account | null>. Update its return type and propagate async and await through the full dependent call chain, including aliased imports. Only add async to affected functions and await to the calls whose results became asynchronous. Preserve all existing names, control flow, operators, arguments, comparisons and fallback values. Leave LocalCache.lookup synchronous, including its call site. Do not change cache.ts.',
    files: {
      'directory.ts': `export interface Account { name: string }
export interface Directory { lookup(id: string): Account | undefined }
`,
      'cache.ts': 'export interface LocalCache { lookup(id: string): string | undefined }\n',
      ...directoryUsers(false),
    },
    unchanged: ['cache.ts'],
    examples: `import type { Account, Directory } from './directory'
import { action } from './route'
import { summary } from './summary'
declare const dir: Directory
const found: Promise<Account | null> = dir.lookup('3')
const text: Promise<string> = action(dir, '3', 'sue')
const label: Promise<string> = summary(dir, { lookup: () => undefined }, '3')
`,
    assertions: `import type { Account, Directory } from './directory'
import type { LocalCache } from './cache'
import { owner } from './owner'
import { canEdit } from './policy'
import { action } from './route'
import { summary } from './summary'
type Data = Check<Equal<Account,{name:string}>>
type Lookup = Check<Equal<Directory['lookup'],(id:string)=>Promise<Account|null>>>
type Name = Check<Equal<typeof owner,(dir:Directory,id:string)=>Promise<string>>>
type Permit = Check<Equal<typeof canEdit,(dir:Directory,id:string,actor:string)=>Promise<boolean>>>
type Route = Check<Equal<typeof action,(dir:Directory,id:string,actor:string)=>Promise<string>>>
type Text = Check<Equal<typeof summary,(dir:Directory,cache:LocalCache,id:string)=>Promise<string>>>
declare const dir: Directory
// @ts-expect-error the result must be awaited
const invalid: Account | undefined = dir.lookup('pending')`,
    expected: directoryUsers(true),
  },
]
