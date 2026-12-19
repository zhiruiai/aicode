import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { benchmarkRepoMap } from './repo-map.ts'
import { benchmarkRename } from './rename.ts'
import { benchmarkFocus } from './focus.ts'
import { benchmarkReadHistory } from './read-history.ts'
import { benchmarkLearning } from './learning.ts'
import {
  boot,
  contextWindow,
  defineTool,
  estimate,
  permissions,
  register,
  toolkit,
} from '../src/index.ts'

const delayMs = 8
const samples = 5
const calls = Array.from({ length: 16 }, (_, i) => ({
  id: String(i),
  name: 'read',
  arguments: JSON.stringify({ file: i }),
}))
const fixtures = calls.map(({ id }) =>
  Array.from({ length: 128 }, (_, i) => `export const value${i} = "${id}-${i}"`).join('\n'),
)
const read = defineTool({
  name: 'read',
  description: 'Synthetic read',
  access: 'read',
  schema: z.strictObject({ file: z.int() }),
  run: ({ file }, { signal }) => delay(delayMs, fixtures[file] ?? '', { signal }),
})

async function measure(concurrency: number) {
  const app = await boot([permissions(), toolkit(concurrency), register('fixture', [read])])
  const signal = new AbortController().signal
  const timings: number[] = []
  try {
    for (let i = 0; i <= samples; i++) {
      const start = performance.now()
      const results = await app.tools.batch(calls, signal)
      const ms = performance.now() - start
      if (
        results.length !== calls.length ||
        results.some((r, j) => !r.ok || r.content !== fixtures[j])
      ) {
        throw new Error('Invalid synthetic batch')
      }
      if (i > 0) timings.push(ms) // Exclude the warm-up.
    }
    return timings.sort((a, b) => a - b)[Math.floor(samples / 2)]!
  } finally {
    await app.fiber.dispose()
  }
}

async function compareHistory(limit: number) {
  const app = await boot([contextWindow(limit)])
  try {
    const view = app.window.open('Inspect generated modules.', [], [])
    const history = [...view.snapshot().messages]
    let full = estimate(history)
    let windowed = full
    for (const [i, call] of calls.entries()) {
      const content = fixtures[i]!
      const reply = { content: '', calls: [call] }
      view.append(reply, [{ id: call.id, ok: true, content }])
      history.push({ role: 'assistant', ...reply }, { role: 'tool', id: call.id, content })
      // Apply the same byte-based estimate to both transcripts, excluding envelope overhead.
      full += estimate(history)
      windowed += estimate(view.snapshot().messages)
    }
    return {
      metric: 'Synthetic cumulative input tokens estimated from UTF-8 bytes (older rounds evicted)',
      prompts: calls.length + 1,
      limit,
      finalBudgetUsed: view.snapshot().tokens,
      full,
      windowed,
      windowToFullRatio: windowed / full,
    }
  } finally {
    await app.fiber.dispose()
  }
}

const serialMs = await measure(1)
const concurrentMs = await measure(4)
console.log(
  JSON.stringify({
    metric: 'Synthetic median read batch latency',
    samples,
    reads: calls.length,
    delayMs,
    serialMs,
    concurrency: 4,
    concurrentMs,
    speedup: serialMs / concurrentMs,
  }),
)
console.log(JSON.stringify(await compareHistory(8192)))
console.log(JSON.stringify(await benchmarkFocus()))
console.log(JSON.stringify(await benchmarkRepoMap()))
console.log(JSON.stringify(await benchmarkReadHistory()))
console.log(JSON.stringify(await benchmarkRename()))
console.log(JSON.stringify(await benchmarkLearning()))
