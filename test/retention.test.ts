import assert from 'node:assert/strict'
import test from 'node:test'
import { boot } from '../src/core/index.ts'
import { contextWindow, estimate } from '../src/plugins/context.ts'

test('a long recent answer keeps both ends without crowding out an earlier user decision', async (t) => {
  const app = await boot([contextWindow(2200)])
  t.after(app.fiber.dispose)
  const view = app.window.open(
    'continue',
    [
      { prompt: 'choose stable', answer: 'accepted' },
      { prompt: 'last request', answer: 'START ' + '\\\n🙂'.repeat(16000) + ' END' },
    ],
    [],
  )
  const { messages, tokens } = view.snapshot()
  assert.match(
    messages[1]?.content ?? '',
    /choose stable.*last request.*START.*truncated.*END.*continue/s,
  )
  assert.ok(tokens <= 2200)
  assert.ok(estimate(messages) <= tokens)
})

test('short tools leave available space for one large diagnostic and its final error', async (t) => {
  const app = await boot([contextWindow(2100)])
  t.after(app.fiber.dispose)
  const view = app.window.open('inspect', [], [])
  const calls = Array.from({ length: 12 }, (_, i) => ({
    id: String(i),
    name: 'inspect',
    arguments: '{}',
  }))
  view.append(
    { content: '', calls },
    calls.map(({ id }) => ({
      id,
      ok: true,
      content: id === '11' ? 'x'.repeat(30000) + 'final error' : 'ok',
    })),
  )
  const { messages, tokens } = view.snapshot()
  const diagnostic = messages.at(-1)?.content ?? ''
  assert.match(diagnostic, /final error$/)
  assert.ok(diagnostic.length > 1000)
  assert.ok(tokens <= 2100)
})

test('eviction retains compact mutation and failure evidence without code, arguments or reasoning', async (t) => {
  const app = await boot([contextWindow(1500)])
  t.after(app.fiber.dispose)
  const view = app.window.open('fix issue', [], [])
  view.append(
    {
      content: '',
      reasoning: 'private thought',
      calls: [
        {
          name: 'edit',
          id: 'a',
          arguments: JSON.stringify({ path: 'src/target.ts', old: 'private source' }),
        },
        { name: 'run', id: 'b', arguments: JSON.stringify({ program: 'private command' }) },
      ],
    },
    [
      { id: 'a', ok: true, access: 'write', content: 'private result' },
      { id: 'b', ok: false, content: 'private failure' },
    ],
  )
  for (let i = 0; i < 12; i++) {
    const id = String(i)
    view.append({ content: '', calls: [{ name: 'read', id, arguments: '{}' }] }, [
      { id, ok: true, access: 'read', content: 'x'.repeat(30000) + 'final ' + i },
    ])
  }
  const { messages, tokens } = view.snapshot()
  const task = messages[1]?.content ?? ''
  assert.match(task, /fix issue.*src\/target\.ts.*run.*fail/s)
  assert.doesNotMatch(JSON.stringify(messages), /private/)
  assert.match(messages.at(-1)?.content ?? '', /final 11$/)
  assert.ok(tokens <= 1500)
  assert.ok(estimate(messages) <= tokens)
  view.append({ content: '', calls: [{ name: 'checkpoint', id: 'c', arguments: '{}' }] }, [
    { id: 'c', ok: true, content: 'next step' },
  ])
  assert.doesNotMatch(JSON.stringify(view.snapshot().messages), /target\.ts/)
})
