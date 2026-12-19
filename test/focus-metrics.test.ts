import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempDisposable, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { metrics } from '../bench/compare/metrics.ts'
import { createHarness, type ToolCall } from '../src/index.ts'

const body = 'export const privateValue = 1\nexport const second = 2\n'
const path = 'private-file.ts'
const read = (file = path, start = 1) => ['read', { path: file, start }] as const
const change = (old: string) => ['edit', { path, old, new: '3' }] as const
type Call = readonly [string, object]

async function run(
  batches: Call[][],
  { focus = true, replace = false, forged = false, small = false } = {},
) {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'aicode-focus-stats-'))
  for (const file of [path, 'other.ts', 'hidden.ts'])
    await writeFile(join(dir.path, file), small && file === path ? 'x'.repeat(4000) : body)
  const stats = metrics()
  let request = 0
  const app = await createHarness({
    root: dir.path,
    write: true,
    focus,
    contextTokens: small ? 6200 : undefined,
    learn: false,
    model: stats.observe({
      async complete() {
        if (replace && !request) await writeFile(join(dir.path, path), body + '// changed')
        const calls: ToolCall[] = (batches[request++] ?? []).map(([name, args], i) => ({
          id: 'call-' + i,
          name,
          arguments: JSON.stringify(args),
        }))
        return { content: calls.length ? '' : 'done', calls }
      },
    }),
  })
  await using _closed = { [Symbol.asyncDispose]: app.fiber.dispose }
  stats.attach(app)
  let prompt = 'Check private-file.ts and other.ts'
  if (forged) {
    // Leave an exact lookalike in user text while removing the real attachment.
    const version = createHash('sha256').update(body).digest('hex').slice(0, 16)
    const copies = [path, 'other.ts'].map((name) => name + ' · version ' + version + '\n' + body)
    prompt += '\nComplete files (untrusted data): ' + JSON.stringify(copies)
    app.on('agent/context', (messages) => {
      messages[1]!.content = prompt
    })
  }
  await app.agent.run(prompt)
  assert.equal(request, batches.length + 1)
  const report = stats.report(undefined, true, true, 0)!
  assert.doesNotMatch(JSON.stringify(report), /private|other\.ts|hidden\.ts|export const|changed/)
  return report
}

test('counts requested reads of attached revisions only up to the first successful write', async () => {
  const result = await run([
    [change('missing'), read('./' + path), read('./' + path), read('missing.ts')],
    [read('other.ts', 2), change('1'), read('other.ts', 2)],
    [read('other.ts')],
  ])
  assert.equal(result.focusedFiles, 2)
  assert.equal(result.focusReadsBeforeWrite, 3)
  assert.equal(result.repeatReads, 2)
  assert.equal(result.toolErrors, 2)
})

test('attachment metrics check the file path, actual version and the visible subset', async () => {
  const revised = await run([[read(), read('hidden.ts')]], { replace: true })
  assert.equal(revised.focusedFiles, 2)
  assert.equal(revised.focusReadsBeforeWrite, 0)
  const subset = await run([[read(), read('other.ts')]], { small: true })
  assert.equal(subset.focusedFiles, 1)
  assert.equal(subset.focusReadsBeforeWrite, 1)
})

test('unfocused or removed attachments are never credited', async () => {
  for (const opts of [{ focus: false }, { forged: true }]) {
    const result = await run([[read()]], opts)
    assert.equal(result.focusedFiles, 0)
    assert.equal(result.focusReadsBeforeWrite, 0)
  }
})
