import assert from 'node:assert/strict'
import { mkdtempDisposable, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHarness, estimate } from '../src/index.ts'

// Include the filesystem walk, ranking and context projection. Harness boot,
// fixture generation and network latency are outside the timed region.
export async function benchmarkRepoMap() {
  await using root = await mkdtempDisposable(join(tmpdir(), 'aicode-map-bench-'))
  const files = 150
  const perFile = 20
  for (let i = 0; i < files; i++) {
    const body = Array.from(
      { length: perFile },
      (_, j) => 'export function price' + i + 'Tier' + j + '(n: number) { return n * ' + j + ' }',
    )
    if (i) body.unshift("import './rates" + (i - 1) + "'")
    await writeFile(join(root.path, 'rates' + i + '.ts'), body.join('\n'))
  }
  const task = 'Find the callers and dependencies of price100Tier19.'
  let note = ''
  const app = await createHarness({
    root: root.path,
    repoMap: true,
    temporarySessions: true,
    learn: false,
    model: {
      async complete({ messages }) {
        const input = messages[1]!.content
        assert.ok(input.startsWith(task))
        const map = input.slice(task.length)
        assert.match(map, /Repository map .*rates100\.ts L21 price100Tier19/)
        assert.match(map, /-> rates99\.ts <- rates101\.ts/)
        assert.doesNotMatch(map, /return n|rates50\.ts/)
        assert.ok(estimate(map) <= 600)
        if (note) assert.equal(note, map)
        note = map
        return { content: 'ok', calls: [] }
      },
    },
  })
  await using _close = { [Symbol.asyncDispose]: app.fiber.dispose }
  async function sample() {
    const start = performance.now()
    await app.agent.run(task)
    return performance.now() - start
  }
  const firstMs = await sample()
  const warm = []
  for (let i = 0; i < 7; i++) warm.push(await sample())
  return {
    metric: 'TS repository map with workspace scan and simulated one-step answer',
    files,
    declarations: files * perFile,
    estimatedMapTokens: estimate(note),
    firstMs,
    samples: warm.length,
    warmMedianMs: warm.sort((a, b) => a - b)[Math.floor(warm.length / 2)],
  }
}
