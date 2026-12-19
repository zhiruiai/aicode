import type { Task } from '../eval/cases.ts'

// The only paths visible to either agent come from inspecting its fixture.
// A syntax target is used only where a limited runtime edit is requested.
const offset = `export function offset(page: number, size: number) {
  return page * size
}
`
const table = `import { offset } from './window'
export function slicePage<T>(rows: readonly T[], page: number, size: number) {
  const start = offset(page, size)
  return rows.slice(start, start + size - 1)
}
`
const projection = `import type { Activity } from './store'
import type { PublicRow } from './types'
export function toEntry(item: Activity): PublicRow {
  return { id: item.id, action: item.action, at: item.at, staffNote: item.staffNote }
}
`

export const navigation: Task[] = [
  {
    name: 'page-window',
    repoMap: true,
    prompt:
      'The public visibleRows table helper skips the first page and drops the last row of full pages. Follow its exports and fix both boundary errors for positive page numbers and sizes. Pages start at one. Adjust only the page factor of the existing offset multiplication and the exclusive slice end, retaining the start plus size form. Preserve signatures and all other code, including the separate zero-based archive.',
    files: {
      'index.ts': "export { visibleRows } from './source/view'\n",
      'client.ts': `import { visibleRows } from './index'
export function firstPage(values: readonly string[]) { return visibleRows(values, 1, 10) }
`,
      'archive.ts': `export function visibleRows(rows: readonly number[], page: number, size: number) {
  return rows.slice(page * size, (page + 1) * size)
}
`,
      'source/view.ts': "export { slicePage as visibleRows } from './table'\n",
      'source/table.ts': table,
      'source/window.ts': offset,
      'source/calendar.ts': `export function offset(day: number, weeks: number) { return day + 7 * weeks }
`,
    },
    unchanged: ['index.ts', 'client.ts', 'archive.ts', 'source/view.ts', 'source/calendar.ts'],
    expected: {
      'source/window.ts': offset.replace('return page', 'return (page - 1)'),
      'source/table.ts': table.replace('size - 1', 'size'),
    },
    examples: `import {visibleRows} from './index'
const page: string[] = visibleRows(['first','second','third'],2,1)`,
    assertions: `import {visibleRows} from './index'
import {offset} from './source/window'
import {slicePage} from './source/table'
import {firstPage} from './client'
type Page = <T>(rows:readonly T[], page:number, size:number)=>T[]
type Calculator = Check<Equal<typeof offset,(page:number,size:number)=>number>>
type Direct = Check<Equal<typeof slicePage,Page>>
type Public = Check<Equal<typeof visibleRows,Page>>
type Consumer = Check<Equal<ReturnType<typeof firstPage>,string[]>>
const selection = visibleRows([1,2,3] as const,1,2)
type Retained = Check<Equal<typeof selection,(1|2|3)[]>>`,
  },
  {
    name: 'audit-redaction',
    repoMap: true,
    prompt:
      'Customer downloads still include staffNote even though only administrators should see it. Trace the public downloadAudit function and DownloadEntry type. Remove that field from both the public row contract and the actual returned object. Keep all other readonly fields and types. In the function delete only the unwanted property, retaining the other mappings and signature. Keep the contract module type-only. Leave storage, administrator reports, exports and clients untouched.',
    files: {
      'index.ts':
        "export {downloadAudit} from './source/report'\nexport type {DownloadEntry} from './source/report'\n",
      'source/report.ts':
        "export {toEntry as downloadAudit} from './rows'\nexport type {PublicRow as DownloadEntry} from './types'\n",
      'source/store.ts': `export interface Activity {
  id: number
  action: 'login' | 'logout'
  at: number
  staffNote: string
}
`,
      'source/types.ts': `export interface PublicRow {
  readonly id: number
  readonly action: 'login' | 'logout'
  readonly at: number
  readonly staffNote: string
}
`,
      'source/rows.ts': projection,
      'source/admin.ts': `import type {Activity} from './store'
export function toEntry(item: Activity) { return {id:item.id, staffNote:item.staffNote} }
`,
      'admin.ts': `import {toEntry} from './source/admin'
import type {Activity} from './source/store'
export function downloadAudit(item: Activity) { return toEntry(item).staffNote }
`,
      'client.ts': `import {downloadAudit, type DownloadEntry} from './index'
import type {Activity} from './source/store'
export function history(entries: readonly Activity[]): DownloadEntry[] {
  return entries.map(downloadAudit)
}
`,
    },
    unchanged: [
      'index.ts',
      'source/report.ts',
      'source/store.ts',
      'source/admin.ts',
      'admin.ts',
      'client.ts',
    ],
    expected: { 'source/rows.ts': projection.replace(', staffNote: item.staffNote', '') },
    examples: `import {downloadAudit} from './index'
const action: string = downloadAudit({id:1,action:'login',at:0,staffNote:'review'}).action`,
    assertions: `import {downloadAudit, type DownloadEntry} from './index'
import type {Activity} from './source/store'
import type {PublicRow} from './source/types'
import {history} from './client'
type Entry = {readonly id:number;readonly action:'login'|'logout';readonly at:number}
type Contract = Check<Equal<PublicRow,Entry>>
type Public = Check<Equal<DownloadEntry,Entry>>
type Exporter = Check<Equal<typeof downloadAudit,(item:Activity)=>Entry>>
type Rows = Check<Equal<ReturnType<typeof history>,Entry[]>>
type TypeOnly = Check<Equal<keyof typeof import('./source/types'),never>>
declare const item: Activity
// @ts-expect-error public rows omit internal notes
downloadAudit(item).staffNote`,
  },
  {
    name: 'batch-receipts',
    repoMap: true,
    prompt:
      'The public PostBatch queue contract loses track of which acknowledgement belongs to each job. Generalize DeliveryAck with an ID parameter constrained to string and defaulting to string. Its only properties should be readonly id of that type and readonly accepted of type boolean. PostBatch must take one mutable or readonly collection of jobs and return a Promise of readonly acknowledgements. Preserve length, order and per-position ID types for tuple inputs, including empty tuples. For ordinary arrays retain the element ID type. Change only the two underlying type-only declarations. Leave the legacy queue, job definition, re-exports and consumers unchanged.',
    files: {
      'index.ts':
        "export type {Submit as PostBatch, Receipt as DeliveryAck} from './source/transport'\n",
      'source/transport.ts':
        "export type {Submit} from './send'\nexport type {Receipt} from './receipt'\n",
      'source/job.ts': 'export interface Job { readonly id: string; readonly payload: string }\n',
      'source/receipt.ts': 'export interface Receipt { id: string; accepted: boolean }\n',
      'source/send.ts': `import type {Job} from './job'
import type {Receipt} from './receipt'
export type Submit = (jobs: Job[]) => Promise<Receipt[]>
`,
      'client.ts': `import type {PostBatch} from './index'
export function enqueue(post: PostBatch) {
  return post([{id:'thumbnail',payload:'x'},{id:'preview',payload:'y'}] as const)
}
`,
      'legacy.ts': `export interface Receipt { id: number; complete: boolean }
export type Submit = (payloads: string[]) => Receipt[]
`,
      'archive.ts': "export type {Submit as PostBatch, Receipt as DeliveryAck} from './legacy'\n",
    },
    unchanged: [
      'index.ts',
      'source/transport.ts',
      'source/job.ts',
      'client.ts',
      'legacy.ts',
      'archive.ts',
    ],
    examples: `import type {PostBatch,DeliveryAck} from './index'
declare const post: PostBatch
const single: Promise<readonly [DeliveryAck<'thumb'>]> = post([{id:'thumb',payload:'x'}] as const)`,
    assertions: `import type {PostBatch,DeliveryAck} from './index'
import {enqueue} from './client'
type Ack<I> = {readonly id:I;readonly accepted:boolean}
type Default = Check<Equal<DeliveryAck,Ack<string>>>
type Typed = Check<Equal<DeliveryAck<'x'>,Ack<'x'>>>
type Pair = Check<Equal<ReturnType<typeof enqueue>,Promise<readonly [Ack<'thumbnail'>,Ack<'preview'>]>>>
declare const post: PostBatch
declare const jobs: {id:'archive'|'mail'; payload:string}[]
declare const tuple: [{id:'first'; payload:string},{id:'second'; payload:string}]
const batch = post(jobs)
const mutable = post(tuple)
const empty = post([] as const)
type List = Check<Equal<typeof batch, Promise<readonly Ack<'archive'|'mail'>[]>>>
type Ordered = Check<Equal<typeof mutable, Promise<readonly [Ack<'first'>,Ack<'second'>]>>>
type Empty = Check<Equal<typeof empty, Promise<readonly []>>>
type TypeOnly = Check<Equal<keyof typeof import('./source/receipt')|keyof typeof import('./source/send'),never>>
// @ts-expect-error jobs must still have a payload
post([{id:'missing'}])
// @ts-expect-error the queue's IDs are strings
post([{id:1, payload:'body'}])
// @ts-expect-error the queue's payloads are strings
post([{id:'upload', payload:false}])
// @ts-expect-error acknowledgements cannot use numeric IDs
type Numeric = DeliveryAck<4>`,
  },
  {
    name: 'dispatch-outcome',
    repoMap: true,
    prompt:
      'Fix the public DeliveryOutcome and DispatchText type contracts behind the asynchronous text delivery API. Each outcome has a status plus exactly one required mutable field. Accepted deliveries carry a string ticket, retries a numeric delayMs, and rejections a string reason. Keep the existing lowercase status literals. DispatchText takes a string and a required scheduling callback and returns a Promise of any delivery outcome. The callback receives only the full retry variant and returns void. Edit only the two underlying type modules. Leave the synchronous preview service, entry points and callers intact.',
    files: {
      'index.ts': "export type {DeliveryOutcome,DispatchText} from './source/api'\n",
      'source/api.ts':
        "export type {Outcome as DeliveryOutcome} from './status'\nexport type {Dispatch as DispatchText} from './dispatch'\n",
      'source/status.ts': `export type Outcome = {
  status: 'accepted' | 'retry' | 'rejected'
  ticket?: string
  delayMs?: number
  reason?: string
}
`,
      'source/dispatch.ts': `import type {Outcome} from './status'
export type Dispatch = (text:string, schedule:(pending:Outcome)=>void)=>Promise<Outcome>
`,
      'source/preview.ts': `export type Outcome = {status:'preview'; rendered:string}
export type Dispatch = (text:string)=>Outcome
`,
      'preview.ts':
        "export type {Outcome as DeliveryOutcome,Dispatch as DispatchText} from './source/preview'\n",
      'client.ts': `import type {DispatchText} from './index'
export function deliver(dispatch: DispatchText, later:(ms:number)=>void) {
  return dispatch('welcome', pending=>later(pending.delayMs))
}
`,
      'receipt.ts': `import type {DeliveryOutcome} from './index'
export function receipt(outcome:DeliveryOutcome): string {
  if (outcome.status === 'accepted') return outcome.ticket
  if (outcome.status === 'rejected') return outcome.reason
  return outcome.delayMs.toFixed()
}
`,
    },
    unchanged: [
      'index.ts',
      'source/api.ts',
      'source/preview.ts',
      'preview.ts',
      'client.ts',
      'receipt.ts',
    ],
    examples: `import type {DeliveryOutcome} from './index'
const queued: DeliveryOutcome = {status:'retry', delayMs:500}`,
    assertions: `import type {DeliveryOutcome,DispatchText} from './index'
import {deliver} from './client'
type Pending = {status:'retry'; delayMs:number}
type All = Pending | {status:'accepted';ticket:string} | {status:'rejected';reason:string}
type Exact = Check<Equal<DeliveryOutcome,All>>
type Send = Check<Equal<DispatchText,(text:string,schedule:(pending:Pending)=>void)=>Promise<All>>>
type Client = Check<Equal<ReturnType<typeof deliver>,Promise<All>>>
type TypeOnly = Check<Equal<keyof typeof import('./source/status')|keyof typeof import('./source/dispatch'),never>>
// @ts-expect-error successful deliveries must have a ticket
const missing: DeliveryOutcome = {status:'accepted'}
// @ts-expect-error failed deliveries cannot carry a success ticket
const mixed: DeliveryOutcome = {status:'rejected',reason:'gone',ticket:'bad'}`,
  },
]
