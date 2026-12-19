import assert from 'node:assert/strict'
import { mkdtempDisposable, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createHarness } from '../src/index.ts'

test('100 focused edits preserve the latest state and full turn log across compactions and restarts', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'aicode-long-session-'))
  const path = 'value.ts'
  const file = join(dir.path, path)
  const session = 'long'
  const source = (i: number) => 'export const value = ' + i + '\n'
  const history = []
  const limit = 8192
  const summaries: number[] = []
  let requests = 0
  let step = 0
  let peak = 0
  await writeFile(file, source(0))
  for (let start = 0; start < 100; start += 25) {
    const app = await createHarness({
      root: dir.path,
      databasePath: join(dir.path, 'history.db'),
      write: true,
      focus: true,
      learn: false,
      contextTokens: limit,
      model: {
        async complete({ messages, tools }) {
          requests++
          const last = messages.at(-1)!
          if (last.role === 'user') {
            assert.ok(last.content.includes('step-' + step + ': change value.ts'))
            assert.ok(last.content.includes(source(step - 1).trim() + '\\n'))
            if (step > 1) assert.ok(last.content.includes('saved-' + (step - 1) + '.'))
            assert.ok(tools.some((t) => t.name === 'edit'))
            assert.deepEqual(tools, app.tools.specs())
            const args = { path, whole: true, new: source(step) }
            return {
              content: '',
              calls: [{ id: 'edit', name: 'edit', arguments: JSON.stringify(args) }],
            }
          }
          assert.equal(last.role, 'tool')
          assert.match(last.content, /^Edited value\.ts/)
          assert.ok(tools.some((t) => t.name === 'read'))
          return { content: 'saved-' + step + '.', calls: [] }
        },
      },
    })
    try {
      assert.equal(app.sessions.revision(session), start)
      app.on('agent/event', (e) => {
        if (e.type === 'step') peak = Math.max(peak, e.contextTokens)
      })
      app.on('agent/compact', (_, revision) => {
        summaries.push(revision)
      })
      for (step = start + 1; step <= start + 25; step++) {
        const prompt = 'step-' + step + ': change value.ts to ' + step
        const result = await app.agent.run(prompt, { session })
        assert.equal(result.steps, 2)
        assert.equal(await readFile(file, 'utf8'), source(step))
        history.push({ prompt, answer: 'saved-' + step + '.' })
      }
      assert.deepEqual(app.sessions.export(session), history)
    } finally {
      await app.fiber.dispose()
    }
  }
  assert.equal(requests, 200)
  assert.ok(peak > 0 && peak <= limit)
  assert.ok(summaries.length >= 3)
  assert.deepEqual(
    summaries,
    Array.from(new Set(summaries)).sort((a, b) => a - b),
  )
})
