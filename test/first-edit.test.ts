import assert from 'node:assert/strict'
import test from 'node:test'
import { trial } from '../bench/compare/trial.ts'
import type { Task } from '../bench/eval/cases.ts'

const path = 'source/flag.ts'
const task: Task = {
  name: 'flag',
  prompt: 'Fix the exported Flag in source/flag.ts.',
  files: {
    [path]: 'export type Flag = false',
    'api.ts': "export type { Flag } from './source/flag'",
  },
  unchanged: ['api.ts'],
  examples: 'private-example',
  assertions: "import type { Flag } from './api'\ntype HiddenFlag = Check<Equal<Flag,true>>",
}
const target = { model: 'fixture', url: 'https://fixture.invalid/v1', key: 'unused-key' }
const read = { name: 'read', arguments: JSON.stringify({ path }) }
const edit = (old: string, value: string) => ({
  name: 'edit',
  arguments: JSON.stringify({ path, old, new: value }),
})
const fix = edit('false', 'true')
const denied = edit('absent', 'true')

async function scripted(...steps: ((typeof read)[] | 'retry' | 'length')[]) {
  const prompts: string[] = []
  const result = await trial('aicode', task, target, async (_, init) => {
    prompts.push(String(init?.body))
    const step = steps.shift()
    if (step === 'retry')
      return new Response(null, { status: 503, headers: { 'retry-after': '0' } })
    if (!step || step === 'length')
      return Response.json({
        choices: [{ message: { content: 'done' }, finish_reason: step ?? 'stop' }],
      })
    const tool_calls = step.map((fn, i) => ({ type: 'function', id: 'call-' + i, function: fn }))
    return Response.json({ choices: [{ message: { tool_calls }, finish_reason: 'tool_calls' }] })
  })
  assert.deepEqual(steps, [])
  for (const prompt of prompts)
    assert.doesNotMatch(prompt, /HiddenFlag|private-example|held-out|firstEdit|first-edit/)
  assert.doesNotMatch(JSON.stringify(result), /HiddenFlag|private-example|held-out|\.ts|unused-key/)
  return result
}

test('first edit ignores reads and failed edits, counts HTTP retries, and preserves a later repair', async () => {
  const row = await scripted(
    'retry',
    [read],
    [denied],
    [edit('false', 'boolean')],
    [edit('boolean', 'true')],
  )
  assert.equal(row.firstEditRequest, 4)
  assert.equal(row.firstEdit, 'assertions')
  assert.equal(row.status, 'passed')
  assert.equal(row.requests, 6)
})

test('first edit scores the entire successful batch before a later regression', async () => {
  const row = await scripted(
    [edit('false', 'boolean'), denied, edit('boolean', 'true')],
    [edit('true', 'false')],
  )
  assert.equal(row.firstEditRequest, 1)
  assert.equal(row.firstEdit, 'passed')
  assert.equal(row.status, 'assertions')
  assert.equal(row.changed, 0)
})

test('a read and failed edits leave both first-edit fields null', async () => {
  const row = await scripted([read, denied])
  assert.equal(row.firstEditRequest, null)
  assert.equal(row.firstEdit, null)
  assert.equal(row.status, 'assertions')
})

test('a suppression in the first batch remains invalid after cleanup', async () => {
  const bypass = 'true // @ts-ignore'
  const row = await scripted([edit('false', bypass)], [edit(bypass, 'true')])
  assert.equal(row.firstEditRequest, 1)
  assert.equal(row.firstEdit, 'files')
  assert.equal(row.status, 'passed')
})

test('the first edit can pass even if the last model response is incomplete', async () => {
  const row = await scripted([fix], 'length')
  assert.equal(row.firstEditRequest, 1)
  assert.equal(row.firstEdit, 'passed')
  assert.equal(row.status, 'agent')
})
