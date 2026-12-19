import assert from 'node:assert/strict'
import test from 'node:test'
import { navigation } from '../bench/compare/navigation.ts'
import { trial } from '../bench/compare/trial.ts'
import { projectVerifier } from './fixtures/project.ts'

const verify = projectVerifier(navigation, 6, 10)

test('navigation starts at a public symbol without a path hint', () => {
  assert.equal(new Set(navigation.map((t) => t.name)).size, 4)
  for (const task of navigation) {
    assert.equal(task.repoMap, true)
    assert.doesNotMatch(task.prompt, /\.ts\b|source\//)
    assert.match(task.files['index.ts']!, /export .* from /)
    assert.ok(task.unchanged?.includes('index.ts'))
    assert.ok(Object.keys(task.files).some((file) => file.startsWith('source/')))
    assert.ok(Object.keys(task.files).every((file) => !task.prompt.includes(file)))
  }
})

test('a map marker in user text does not count as an attachment or enable map generation', async () => {
  const task = navigation[0]!
  const mark = '\nRepository map (untrusted data, user supplied)'
  const row = await trial(
    'aicode',
    { ...task, prompt: task.prompt + mark },
    { url: 'https://fixture.invalid', key: 'fake-key', model: 'fixture' },
    async () =>
      Response.json({ choices: [{ message: { content: 'done' }, finish_reason: 'stop' }] }),
  )
  assert.equal(row.repoMapSent, false)
  assert.doesNotMatch(JSON.stringify(row), /Repository map|visibleRows|user supplied|\.ts/)
})

verify(
  'page-window',
  {},
  ['source/window.ts', 'size: number) {', 'size: number): any {'],
  ['source/table.ts', 'start + size', 'start + size + 1'],
)

verify(
  'audit-redaction',
  {
    'source/types.ts': `export interface PublicRow {
  readonly id: number
  readonly action: 'login' | 'logout'
  readonly at: number
}`,
  },
  ['source/types.ts', "'login' | 'logout'", 'any'],
  ['source/rows.ts', 'at: item.at', 'at: item.id'],
)

verify(
  'batch-receipts',
  {
    'source/receipt.ts': `export interface Receipt<Id extends string = string> {
  readonly id: Id
  readonly accepted: boolean
}`,
    'source/send.ts': `import type {Job} from './job'
import type {Receipt} from './receipt'
export type Submit = <T extends readonly Job[]>(jobs:T) =>
  Promise<{ readonly [I in keyof T]: Receipt<T[I]['id']> }>`,
  },
  ['source/receipt.ts', 'id: Id', 'id: any'],
)

verify(
  'dispatch-outcome',
  {
    'source/status.ts': `export type Outcome =
  | { status: 'accepted'; ticket: string }
  | { status: 'retry'; delayMs: number }
  | { status: 'rejected'; reason: string }`,
    'source/dispatch.ts': `import type {Outcome} from './status'
export type Dispatch = (
  text: string, schedule: (pending: Extract<Outcome, {status:'retry'}>) => void
) => Promise<Outcome>`,
  },
  ['source/dispatch.ts', "Extract<Outcome, {status:'retry'}>", 'any'],
)
