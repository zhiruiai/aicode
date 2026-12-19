import { projects } from '../bench/compare/projects.ts'
import { projectVerifier } from './fixtures/project.ts'

const verify = projectVerifier(projects, 3, 6)

verify(
  'service-adapter',
  {},
  ['adapter.ts', 'fromRow(row: Row) {', 'fromRow(row: Row): any {'],
  ['adapter.ts', '??', '||'],
)

verify(
  'package-export',
  {},
  [
    'index.ts',
    'export type { CsvOptions, JsonOptions }',
    'export type CsvOptions = any\nexport type { JsonOptions }',
  ],
  [
    'source/index.ts',
    "export { encode as encodeCsv } from './csv'",
    "import { encode as encodeCsv } from './csv'\nexport { encodeCsv }",
  ],
)

verify(
  'job-options',
  {
    'options.ts':
      'export interface JobOptions { readonly queue: string; readonly retries?: number; readonly audit?: boolean }',
  },
  ['options.ts', 'retries?: number', 'retries?: any'],
  ['defaults.ts', '?? 3', '|| 3'],
)

verify(
  'async-state',
  {
    'state.ts': `export type State<T, E = Error> =
  | { phase: 'loading' }
  | { phase: 'done'; data: T }
  | { phase: 'error'; cause: E }
`,
    'port.ts': `import type { State } from './state'
export interface Loader<T, E = Error> {
  current(): State<T, E>
  reload(): Promise<Exclude<State<T, E>, {phase: 'loading'}>>
}
`,
  },
  ['port.ts', "Exclude<State<T, E>, {phase: 'loading'}>", 'any'],
)

verify(
  'invoice-rename',
  {},
  ['serialize.ts', 'write(invoice: Invoice): Wire', 'write(invoice: Invoice): any'],
  ['serialize.ts', 'invoice.amountCents', 'invoice.amountCents + 1'],
)

verify(
  'event-router',
  {
    'events.ts': `import type { Channels } from './channels'
export type Message<K extends keyof Channels = keyof Channels> = {
  [N in K]: { name: N; body: Channels[N] }
}[K]
`,
    'listeners.ts': `import type { Channels } from './channels'
import type { Message } from './events'
export type Listeners = { [K in keyof Channels]: (event: Message<K>) => void }
`,
  },
  ['listeners.ts', 'event: Message<K>', 'event: any'],
)
