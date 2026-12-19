import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempDisposable, writeFile, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { type Model, type ToolCall, createHarness } from '../src/index.ts'

const invoke = (name: string, args: unknown): ToolCall => ({
  id: name,
  name,
  arguments: JSON.stringify(args),
})
const delegate = invoke('delegate', {
  tasks: [
    { role: 'implement', task: 'fix calc' },
    { role: 'review', task: 'review calc' },
  ],
})
test('a team works concurrently in separate projects, reports patches, and charges the parent', async (t) => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'team-'))
  const file = join(dir.path, 'calc.js')
  await writeFile(file, '1+1')
  await writeFile(join(dir.path, '.env'), 'private')
  let active = 0,
    peak = 0
  const model: Model = {
    async complete({ messages, tools }) {
      const names = tools.map((tool) => tool.name)
      const last = messages.at(-1)
      const usage = { input: 10, output: 5, cached: 2 }
      if (names.includes('delegate')) {
        if (last?.role === 'user') return { content: '', calls: [delegate], usage }
        assert.match(last?.content ?? '', /patched/)
        assert.match(last?.content ?? '', /reviewed/)
        assert.match(last?.content ?? '', /2\+2/)
        return { content: 'done', calls: [], usage }
      }
      assert.ok(!names.includes('run'))
      if (last?.role === 'user') {
        peak = Math.max(peak, ++active)
        await pause(30)
        active--
        const task = names.includes('edit')
          ? invoke('edit', { path: 'calc.js', old: '1+1', new: '2+2' })
          : invoke('read', { path: 'calc.js' })
        return { content: '', calls: [task], usage }
      }
      assert.match(last?.content ?? '', names.includes('edit') ? /Edited/ : /1\+1/)
      return { content: names.includes('edit') ? 'patched' : 'reviewed', calls: [], usage }
    },
  }
  const app = await createHarness({ root: dir.path, model, team: true, write: true })
  t.after(app.fiber.dispose)
  const result = await app.agent.run('Check calc')
  assert.equal(peak, 2)
  assert.deepEqual(result.usage, { input: 60, output: 30, cached: 12 })
  assert.equal(result.steps, 6)
  assert.equal(await readFile(file, 'utf8'), '1+1')
})

test('workers split spare capacity and leave a final step for the coordinator', async (t) => {
  await using root = await mkdtempDisposable(join(tmpdir(), 'team-cap-'))
  let workers = 0
  const app = await createHarness({
    root: root.path,
    team: true,
    steps: 4,
    budget: 5200,
    model: {
      async complete({ messages, tools, maxTokens }) {
        const usage = { input: 600, output: 50, cached: 0 }
        if (tools.some((t) => t.name === 'delegate')) {
          if (messages.length === 2)
            return { content: '', calls: [delegate], usage: { ...usage, input: 1000 } }
          return { content: 'done', calls: [], usage }
        }
        workers++
        assert.ok(maxTokens > 0)
        await pause(20)
        return { content: 'ok', calls: [], usage }
      },
    },
  })
  t.after(app.fiber.dispose)
  const result = await app.agent.run('work')
  assert.equal(workers, 2)
  assert.equal(result.steps, 4)
  assert.equal(result.usage.input, 2800)
})
