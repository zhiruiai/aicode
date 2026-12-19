import assert from 'node:assert/strict'
import test from 'node:test'
import { benchmarkRename } from '../bench/rename.ts'

test('offline rename benchmark verifies both workflows with equal batched request counts', async (t) => {
  const network = t.mock.method(globalThis, 'fetch', () =>
    assert.fail('Unexpected network request'),
  )
  const result = await benchmarkRename(2)
  assert.equal(network.mock.callCount(), 0)
  assert.equal(result.samples, 2)
  assert.match(result.resultSHA256, /^[a-f0-9]{64}$/)
  assert.equal(result.files, 6)
  assert.equal(result.changedFiles, 5)
  assert.deepEqual(result.manual.operations, { search: 1, read: 6, edit: 5, 'code.diagnostics': 1 })
  assert.deepEqual(result.semantic.operations, {
    'code.symbols': 1,
    'code.rename': 1,
    rename: 1,
    'code.diagnostics': 1,
  })
  // The scripts use the same prompt, schemas and model call count. Guard the
  // relative context cost, never the elapsed time of a particular machine.
  for (const metric of ['inputTokens', 'outputTokens', 'toolCalls', 'toolResultBytes'] as const) {
    assert(result.semantic[metric] < result.manual[metric], 'Rename regression in ' + metric)
  }
  for (const run of [result.manual, result.semantic]) {
    assert.equal(run.requests, 5)
    assert.equal(
      run.toolCalls,
      Object.values(run.operations).reduce((sum, value) => sum + value, 0),
    )
    assert.equal(run.toolErrors, 0)
    assert(run.inputTokens > 0 && run.outputTokens > 0 && run.toolResultBytes > 0)
    assert(Number.isFinite(run.medianMs) && run.medianMs >= 0)
  }
})
