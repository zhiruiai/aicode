import assert from 'node:assert/strict'
import { mkdtempDisposable, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHarness, estimate, type Message } from '../src/index.ts'

// Compare the same model inputs with and without retiring the initial
// snapshots. All tool arguments, results and definitions are held fixed.
export async function benchmarkFocus() {
  await using root = await mkdtempDisposable(join(tmpdir(), 'aicode-focus-'))
  const files = ['rates.ts', 'discounts.ts']
  const body = Array.from({ length: 80 }, (_, i) => 'export const tier' + i + ' = ' + i).join('\n')
  for (const file of files) await writeFile(join(root.path, file), body)
  let pinned = 0
  let current = 0
  let initial: Message | undefined
  let step = 0
  const ctx = await createHarness({
    root: root.path,
    focus: true,
    write: true,
    learn: false,
    model: {
      async complete({ messages, tools }) {
        initial ??= messages[1]!
        const replay = messages.with(1, initial)
        current += estimate({ messages, tools })
        pinned += estimate({ messages: replay, tools })
        assert.equal(
          messages[1]!.content.split('export const tier0').length - 1,
          Math.max(0, files.length - step),
        )
        const path = files[step]
        if (step > files.length) return { content: 'done', calls: [] }
        const args = path
          ? { path, old: 'tier0 = 0', new: 'tier0 = 99', version: 'read' }
          : { query: 'tier0 = 99' }
        return {
          content: '',
          calls: [
            { name: path ? 'edit' : 'search', id: String(++step), arguments: JSON.stringify(args) },
          ],
        }
      },
    },
  })
  await using _cleanup = { [Symbol.asyncDispose]: ctx.fiber.dispose }
  const result = await ctx.agent.run('Update tier0 in rates.ts and discounts.ts and verify both.')
  for (const file of files)
    assert.equal(
      await readFile(join(root.path, file), 'utf8'),
      body.replace('tier0 = 0', 'tier0 = 99'),
    )
  assert.ok(current < pinned)
  return {
    metric: 'Offline focus, estimated cumulative input against retaining both initial snapshots',
    requests: result.steps,
    files: files.length,
    pinned,
    current,
    savedFraction: 1 - current / pinned,
  }
}
