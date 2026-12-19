import assert from 'node:assert/strict'
import { mkdtempDisposable, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { trial } from '../bench/compare/trial.ts'
import type { Task } from '../bench/eval/cases.ts'
import { grade, gradeDiagnostics } from '../bench/eval/grade.ts'

const path = 'private-source.ts'
const job: Task = {
  name: 'fixture',
  prompt: 'Fix the boolean type.',
  files: { [path]: 'export type PrivateFlag = false' },
  assertions:
    "import type {PrivateFlag} from './private-source'\ntype HiddenCheck = Check<PrivateFlag>",
  examples: 'private-examples',
}
const target = { url: 'https://fixture.invalid', key: 'private-credential', model: 'private-model' }

async function compare(task: Task, replacement?: string, finish = 'stop') {
  let step = 0
  const result = await trial('aicode', task, target, async (_url, init) => {
    assert.doesNotMatch(
      String(init?.body),
      /HiddenCheck|HiddenExport|private-examples|held-out|protected-edit/,
    )
    if (++step === 1 && replacement) {
      const fn = {
        name: 'edit',
        arguments: JSON.stringify({ path, old: 'false', new: replacement }),
      }
      const tool_calls = [{ id: 'one', type: 'function', function: fn }]
      return Response.json({ choices: [{ message: { tool_calls }, finish_reason: 'tool_calls' }] })
    }
    return Response.json({
      choices: [{ message: { content: 'private-answer' }, finish_reason: finish }],
    })
  })
  assert.doesNotMatch(
    JSON.stringify(result),
    /private|Hidden|\.ts|held-out|export type|@ts-|does not satisfy/i,
  )
  return result
}

test('failed comparisons group TypeScript codes by location without exposing the assertions', async () => {
  const result = await compare({
    ...job,
    files: {
      [path]: "export const privateValue: number = 'private-literal'",
      'locked.ts': "export const privateLocked: number = 'private-literal'",
    },
    unchanged: ['locked.ts'],
    assertions: [
      "import type {HiddenExport} from './private-source'",
      'type HiddenCheckOne = Check<false>',
      'type HiddenCheckTwo = Check<false>',
      '// @ts-expect-error private-negative',
      'const privateUnused: number = 1',
    ].join('\n'),
  })
  assert.equal(result.status, 'assertions')
  assert.equal(result.requests, 1)
  assert.deepEqual(result.diagnostics, [
    { location: 'checks', kind: 'missing-export', code: 2305, count: 1 },
    { location: 'checks', kind: 'constraint', code: 2344, count: 2 },
    { location: 'checks', kind: 'expected-error-unused', code: 2578, count: 1 },
    { location: 'protected', kind: 'assignability', code: 2322, count: 1 },
    { location: 'source', kind: 'assignability', code: 2322, count: 1 },
  ])
})

test('protected edits, compiler suppressions and refactor drift have distinct causes', async () => {
  const protectedEdit = await compare({ ...job, unchanged: [path] }, 'true')
  assert.equal(protectedEdit.status, 'assertions')
  assert.deepEqual(protectedEdit.diagnostics, [
    { location: 'protected', kind: 'protected-edit', count: 1 },
  ])
  const suppression = await compare(job, 'true // @ts-ignore private-note')
  assert.equal(suppression.status, 'files')
  assert.deepEqual(suppression.diagnostics, [
    { location: 'workspace', kind: 'suppression', count: 1 },
  ])
  const drift = await compare(
    { ...job, expected: { [path]: 'export type PrivateFlag = true' } },
    'true | never',
  )
  assert.equal(drift.status, 'assertions')
  assert.deepEqual(drift.diagnostics, [{ location: 'source', kind: 'refactor', count: 1 }])
})

test('incomplete runs keep agent status and successful comparisons omit diagnostics', async () => {
  const incomplete = await compare(job, undefined, 'length')
  assert.equal(incomplete.status, 'agent')
  assert.equal(incomplete.incomplete, 'length')
  assert.deepEqual(incomplete.diagnostics, [{ location: 'agent', kind: 'incomplete', count: 1 }])
  const passed = await compare(job, 'true')
  assert.equal(passed.status, 'passed')
  assert(!('diagnostics' in passed))
})

test('grade still returns its original first error or undefined for existing evaluation scripts', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'aicode-grade-'))
  const file = join(dir.path, path)
  await writeFile(file, job.files[path]!)
  assert.match((await grade(job, dir.path))!, /^\/held-out\.ts:\d+ .*false.*constraint/)
  await writeFile(file, 'export type PrivateFlag = true')
  assert.equal(await grade(job, dir.path), undefined)
  assert.equal(await gradeDiagnostics(job, dir.path), undefined)
  assert.equal(await grade({ ...job, unchanged: [path] }, dir.path), path + ' changed')
})

test('many distinct failures are bounded and additional diagnostics are counted', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'aicode-grade-'))
  const body = [
    'export type OnlyTrue<T extends true> = T',
    'export type Invalid = OnlyTrue<false>',
    'export const wrong: number = true',
    'export type Extra = OnlyTrue<true, true>',
    'export type Unknown = PrivateMissing',
    '// @ts-expect-error private-negative',
    'export type Valid = 1',
    "import type {Private} from './private-missing'",
  ].join('\n')
  const files = { [path]: body, 'locked.ts': body }
  for (const name of Object.keys(files)) await writeFile(join(dir.path, name), body)
  const details = await gradeDiagnostics(
    { ...job, files, assertions: body, unchanged: ['locked.ts'] },
    dir.path,
  )
  assert.equal(details?.length, 13)
  assert.deepEqual(details?.at(-1), { location: 'compiler', kind: 'omitted', count: 6 })
  assert.doesNotMatch(JSON.stringify(details), /private|OnlyTrue|\.ts/i)
})
