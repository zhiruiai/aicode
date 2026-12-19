import assert from 'node:assert/strict'
import test from 'node:test'
import { benchmarkLearning } from '../bench/learning.ts'
import { pairedLearning } from '../bench/compare/learning.ts'

test('paired repairs earn a recommendation, then lose it after a real regression', async () => {
  const { pairs, off, on } = await benchmarkLearning()
  assert.equal(off.passed, 5)
  assert.equal(on.passed, off.passed)
  assert.equal(off.advised, 0)
  assert.deepEqual(
    pairs.map(({ on }) => [on.status, on.confirmations, on.advice]),
    [
      ['candidate', 0, 'none'],
      ['candidate', 1, 'check'],
      ['active', 2, 'check'],
      ['active', 2, 'repair'],
      ['retired', 2, 'repair'],
      ['retired', 2, 'none'],
    ],
  )
  for (const { phase, off, on } of pairs) {
    const expected = phase !== 'regression'
    for (const side of [off, on]) {
      assert.equal(side.passed, expected)
      assert.equal(side.completed, expected)
      assert.deepEqual(side.checks, [false, expected])
    }
    assert.equal(off.tools - on.tools, on.advice === 'none' ? 0 : 1)
  }
})

test('meter both holdouts separately and reject a correct file if the requested initial check was skipped', async () => {
  const order: boolean[] = []
  const target = { url: 'https://fixture.invalid/v1', key: 'never-echo', model: 'test' }
  const rows = await pairedLearning(target, true, async (_, init) => {
    const body = String(init!.body)
    assert.doesNotMatch(body, /aicode-learning-|evidence\.sqlite|never-echo/)
    const done = body.includes('Edited settings.json')
    if (!done) order.push(body.includes('past repairs used'))
    const args = { path: 'settings.json', old: '"limit":8', new: '"limit":64' }
    const tool_calls = [
      { id: 'c', type: 'function', function: { name: 'edit', arguments: JSON.stringify(args) } },
    ]
    const message = done ? { content: 'done' } : { tool_calls }
    return Response.json({
      choices: [{ message, finish_reason: done ? 'stop' : 'tool_calls' }],
      usage: { prompt_tokens: 8, completion_tokens: 2 },
    })
  })
  assert.deepEqual(order, [true, false])
  assert.deepEqual(
    rows.map((r) => r.learn),
    [true, false],
  )
  for (const row of rows) {
    assert.equal(row.fileCorrect, true)
    assert.equal(row.passed, false)
    assert.equal(row.checkedFirst, false)
    assert.equal(row.requests, 2)
    assert.equal(row.input + row.output, 20)
  }
})
