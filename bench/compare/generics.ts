import type { Task } from '../eval/cases.ts'
import { navigation } from './navigation.ts'
import { projects } from './projects.ts'

// Reuse the original objects so repeated tasks keep their existing fingerprints.
export const generics: Task[] = [
  projects.find((task) => task.name === 'event-router')!,
  navigation.find((task) => task.name === 'batch-receipts')!,
  {
    name: 'search-facets',
    prompt:
      'Repair the generic search contracts in filters.ts and rules.ts for records with required fields. Keep the existing Filter<M,K> constraint and default. Each selected field needs a separate mutable filter with field, op and value. The is operation takes the exact field type. Only wholly numeric fields additionally support a between operation whose value is a readonly pair of numbers. Rules<M> must contain one required mutable callback per field, accepting exactly the filters for that field and returning boolean. Keep both modules type-only and leave catalog.ts and client.ts unchanged.',
    files: {
      'catalog.ts': `export interface Product {
  readonly category: 'book' | 'toy'
  readonly price: number
  active: boolean
}
`,
      'filters.ts': `export type Filter<M, K extends keyof M = keyof M> = {
  field: K
  op: 'is' | 'between'
  value: M[K] | readonly [number,number]
}
`,
      'rules.ts': `import type {Filter} from './filters'
export type Rules<M> = { [K in keyof M]?: (test: Filter<M>) => boolean }
`,
      'client.ts': `import type {Product} from './catalog'
import type {Rules} from './rules'
export const checks: Rules<Product> = {
  category: test => test.value.length > 0,
  price: test => test.op === 'between' ? test.value[0] <= test.value[1] : test.value >= 0,
  active: test => test.value,
}
`,
    },
    unchanged: ['catalog.ts', 'client.ts'],
    examples: `import {checks} from './client'
const valid: boolean = checks.price({field:'price', op:'between', value:[10,20]})`,
    assertions: `import type {Filter} from './filters'
import type {Rules} from './rules'
import {checks} from './client'
type Schema = {readonly 7: 'a'|'b'; score: 1|2; tag: number|string}
type Facet = {field:7;op:'is';value:'a'|'b'}
type Score = {field:'score';op:'is';value:1|2}
type Range = {field:'score';op:'between';value:readonly [number,number]}
type Tag = {field:'tag';op:'is';value:number|string}
type Full = Check<Equal<Filter<Schema>,Facet|Score|Range|Tag>>
type Selected = Check<Equal<Filter<Schema,7|'score'>,Facet|Score|Range>>
type Empty = Check<Equal<Filter<Schema,never>,never>>
type Predicates = Check<Equal<Rules<Schema>,{
  7:(arg:Facet)=>boolean
  score:(arg:Score|Range)=>boolean
  tag:(arg:Tag)=>boolean
}>>
type TypeOnly = Check<Equal<keyof typeof import('./filters') | keyof typeof import('./rules'),never>>
// @ts-expect-error unknown filter keys are not selectable
type UnknownField = Filter<Schema,'name'>
// @ts-expect-error the price callback cannot validate a category
checks.price({field:'category',op:'is',value:'book'})
// @ts-expect-error a boolean facet does not accept a range
checks.active({field:'active',op:'between',value:[0,1]})`,
  },
  {
    name: 'report-columns',
    repoMap: true,
    prompt:
      'The spreadsheet API loses column order and treats every result cell as interchangeable. Fix the public ReportCells<Row, Keys> type and ReadCells callable. ReadCells takes exactly a row and a mutable or readonly list of its keys. Both contracts must preserve order, duplicates and length as a readonly tuple for tuple input, and produce a readonly array for ordinary arrays. Each cell retains its selected field type, including undefined for optional fields. Support numeric keys. Reject unknown columns at type instantiation and at the call site. Change only the two underlying type-only declarations. Keep the re-exports, consumers and plain-text reports unchanged.',
    files: {
      'index.ts': "export type { ReportCells, ReadCells } from './source/report'\n",
      'source/report.ts': `export type { Cells as ReportCells } from './shape'
export type { Project as ReadCells } from './project'
`,
      'source/shape.ts':
        'export type Cells<Row, Keys extends readonly PropertyKey[]> = Row[keyof Row][]\n',
      'source/project.ts': `import type {Cells} from './shape'
export type Project = <Row>(row: Row, keys: (keyof Row)[]) => Cells<Row,(keyof Row)[]>
`,
      'client.ts': `import type { ReadCells } from './index'
import type { Activity } from './source/activity'
export function recap(read: ReadCells, row: Activity) {
  return read(row, ['name', 'minutes', 'name', 7] as const)
}
`,
      'source/activity.ts':
        'export interface Activity { name: string; minutes?: number; readonly 7: boolean }\n',
      'plain-text.ts': `export type Cells = string[]
export type Project = (line: string, separator: string) => Cells
`,
      'legacy.ts':
        "export type { Cells as ReportCells, Project as ReadCells } from './plain-text'\n",
    },
    unchanged: [
      'index.ts',
      'source/report.ts',
      'client.ts',
      'source/activity.ts',
      'plain-text.ts',
      'legacy.ts',
    ],
    examples: `import type {ReadCells} from './index'
declare const read: ReadCells
const cells: readonly [string,number] = read({name:'x',count:2},['name','count'] as const)`,
    assertions: `import type {ReportCells,ReadCells} from './index'
import {recap} from './client'
interface Entry { readonly 9: 'ok'|'warn'; value: number; memo?: string }
type Keys = [9,'memo','value',9]
type Cells = readonly ['ok'|'warn',string|undefined,number,'ok'|'warn']
type Selected = Check<Equal<ReportCells<Entry,Keys>,Cells>>
type None = Check<Equal<ReportCells<Entry,readonly []>,readonly []>>
type AllNames = Check<Equal<ReportCells<Entry,('memo'|'value')[]>,readonly (string|number|undefined)[]>>
type Consumer = Check<Equal<ReturnType<typeof recap>,readonly [string,number|undefined,string,boolean]>>
type TypeOnly = Check<Equal<keyof typeof import('./source/shape') | keyof typeof import('./source/project'),never>>
declare const read: ReadCells
declare const row: Entry
declare const mutable: Keys
declare const list: readonly (9|'value')[]
const chosen = read(row,mutable)
const dynamic = read(row,list)
const empty = read(row,[] as const)
type Tuple = Check<Equal<typeof chosen,Cells>>
type ArrayValues = Check<Equal<typeof dynamic,readonly ('ok'|'warn'|number)[]>>
type Empty = Check<Equal<typeof empty,readonly []>>
// @ts-expect-error unknown keys must fail at instantiation
type Invalid = ReportCells<Entry,['missing']>
// @ts-expect-error invalid columns cannot participate in calls
read(row,['memo','extra'] as const)
// @ts-expect-error no third parameter
read(row,mutable,5)`,
  },
]
