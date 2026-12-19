import assert from 'node:assert/strict'
import { mkdtempDisposable, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHarness, estimate } from '../src/index.ts'

// Every read has a distinct version, every receipt is unique and the window
// fits the entire run. Under rc.12's exact-match policy the control therefore
// replays the original tool results, with the very same calls and schemas.
export async function benchmarkReadHistory(create = createHarness) {
  await using root = await mkdtempDisposable(join(tmpdir(), 'aicode-read-history-'))
  const path = 'limits.ts'
  const file = join(root.path, path)
  const tiers = [4, 22, 37, 49, 65, 84]
  const limits = Array.from(
    { length: 90 },
    (_, i) => '  tier' + i + ': { daily: ' + (i + 1) * 10 + ', burst: 10 },',
  )
  const source = (lines: string[]) =>
    ['export const limits = {', ...lines, '} as const', ''].join('\n')
  await writeFile(file, source(limits))
  const receipts = new Map<string, string>()
  let rc12Replay = 0
  let current = 0
  let step = 0
  const ctx = await create({
    root: root.path,
    write: true,
    learn: false,
    model: {
      async complete({ messages, tools }) {
        const results = messages.filter((m) => m.role === 'tool')
        assert.equal(results.length, step, 'Unexpected history eviction')
        for (const [i, result] of results.entries()) assert.equal(result.id, String(i + 1))
        const last = results.at(-1)
        if (last) assert.equal(last.content, receipts.get(last.id), 'Latest result must be intact')
        const replay = messages.map((m) =>
          m.role === 'tool' ? { ...m, content: receipts.get(m.id)! } : m,
        )
        rc12Replay += estimate({ messages: replay, tools })
        current += estimate({ messages, tools })
        if (step > tiers.length * 2) return { content: 'Verified.', calls: [] }
        const edit = step % 2 === 1
        const args: Record<string, unknown> = { path }
        if (edit) {
          const key = 'tier' + tiers[(step - 1) / 2] + ': '
          const old = last!.content
            .split('\n')
            .find((line) => line.includes(key))
            ?.replace(/^\d+: /, '')
          assert(old && old.includes('burst: 10'))
          args.old = old
          args.new = old.replace('burst: 10', 'burst: 20')
        }
        return {
          content: '',
          calls: [
            { name: edit ? 'edit' : 'read', id: String(++step), arguments: JSON.stringify(args) },
          ],
        }
      },
    },
  })
  await using _cleanup = { [Symbol.asyncDispose]: ctx.fiber.dispose }
  ctx.on('tool/end', (call, result) => {
    assert(result.ok)
    receipts.set(call.id, result.content)
  })
  const result = await ctx.agent.run(
    'Raise burst to 20 for tiers ' + tiers.join(', ') + ' in limits.ts. Re-read after each change.',
  )
  assert.equal(new Set(receipts.values()).size, step)
  assert.equal(
    await readFile(file, 'utf8'),
    source(
      limits.map((line, i) => (tiers.includes(i) ? line.replace('burst: 10', 'burst: 20') : line)),
    ),
  )
  return {
    metric: 'Offline read/edit loop, estimated cumulative input vs rc.12 exact-match replay',
    requests: result.steps,
    reads: tiers.length + 1,
    edits: tiers.length,
    rc12Replay,
    current,
    savedFraction: 1 - current / rc12Replay,
  }
}
