import assert from 'node:assert/strict'
import { test } from 'node:test'
import { boot } from '../src/core/index.ts'
import { contextWindow, estimate } from '../src/plugins/context.ts'

test('repeated discovery keeps the original results without injecting instructions', async (t) => {
  const app = await boot([contextWindow(4000)])
  t.after(app.fiber.dispose)
  const sequence = ['list', 'search', 'read', 'list', 'search', 'read', 'list']
  for (const mode of ['same', 'changed', 'steered', 'failed', 'write', 'arguments']) {
    const view = app.window.open('inspect', [], [])
    for (const [i, name] of sequence.entries()) {
      const id = String(i)
      if (i === 3 && mode === 'steered') view.steer('Inspect again')
      const args = i === 4 && mode === 'arguments' ? '{"query":"x"}' : '{}'
      view.append({ content: '', calls: [{ name, arguments: args, id }] }, [
        {
          id,
          ok: i !== 4 || mode !== 'failed',
          access: i === 4 && mode === 'write' ? 'write' : 'read',
          content: i === 4 && mode === 'changed' ? 'fresh' : name,
        },
      ])
      const { messages, tokens } = view.snapshot()
      assert.equal(messages.at(-1)!.content, i === 4 && mode === 'changed' ? 'fresh' : name)
      assert.ok(tokens <= 4000)
      assert.equal(messages.filter((m) => m.role === 'tool').length, i + 1)
    }
    assert.doesNotMatch(JSON.stringify(view.snapshot().messages), /repeated read-only sequence/i)
  }
})

test('optional snapshots yield to user corrections without dropping an active task', async (t) => {
  const app = await boot([contextWindow(1600)])
  t.after(app.fiber.dispose)
  const source = { text: 'optional body ' + 'x'.repeat(720), current: () => true }
  const open = () => app.window.open('keep this task', [], [], [], undefined, undefined, [source])
  const update = 'Important change ' + 'z'.repeat(3950)
  for (const afterTool of [false, true]) {
    const view = open()
    assert.match(view.snapshot().messages[1]!.content, /optional body/)
    if (afterTool) {
      const reply = { content: '', calls: [{ name: 'list', arguments: '{}', id: 'a' }] }
      view.reserve(reply)
      view.append(reply, [{ ok: true, id: 'a', content: 'ok' }], update)
    }
    view.steer(update)
    const { messages, tokens } = view.snapshot()
    assert.equal(messages[1]!.content, 'keep this task')
    assert.equal(messages.at(-1)!.content, update)
    assert.ok(tokens <= 1600)
  }
})

test('context keeps the task and matching tool IDs intact under pressure, including reasoning', async (t) => {
  const app = await boot([contextWindow(1400)])
  t.after(app.fiber.dispose)
  const view = app.window.open('修复计数器', [], [])
  for (let i = 0; i < 20; i++) {
    const id = String(i)
    view.append({ content: '', calls: [{ name: 'read', arguments: '{}', id }], reasoning: 'r' }, [
      { id, ok: true, content: 'old'.repeat(5000) + 'end' + id },
    ])
  }
  const { messages, tokens } = view.snapshot()
  assert.ok(tokens <= 1400)
  assert.ok(estimate(messages) <= 1400)
  assert.equal(messages[1]?.content, '修复计数器')
  assert.deepEqual(messages.slice(-2, -1), [
    {
      role: 'assistant',
      content: '',
      calls: [{ name: 'read', arguments: '{}', id: '19' }],
      reasoning: 'r',
    },
  ])
  assert.match(messages.at(-1)?.content ?? '', /end19$/)
  assert.throws(() => app.window.open('x'.repeat(9000), [], []), /context/i)
})

test('checkpoint replaces completed rounds, never accepts an orphan tool result or drops the live task', async (t) => {
  const app = await boot([contextWindow()])
  t.after(app.fiber.dispose)
  const view = app.window.open('active task', [{ prompt: 'first', answer: 'earlier' }], [])
  const reply = { content: '', calls: [{ name: 'read', arguments: '{}', id: 'a' }] }
  assert.throws(() => view.append(reply, [{ id: 'b', content: 'orphan', ok: true }]), /match/)
  view.append(reply, [{ id: 'a', content: 'old data', ok: true }])
  view.append({ content: '', calls: [{ name: 'checkpoint', id: 'checkpoint', arguments: '{}' }] }, [
    { id: 'checkpoint', ok: true, content: 'run focused tests' },
  ])
  const { messages } = view.snapshot()
  assert.equal(messages.length, 2)
  assert.match(messages[1]?.content ?? '', /earlier.*active task.*run focused tests/s)
  assert.doesNotMatch(JSON.stringify(messages), /old data/)
})

test('compact short duplicate file results without treating different versions as equivalent', async (t) => {
  const app = await boot([contextWindow()])
  t.after(app.fiber.dispose)
  const view = app.window.open('inspect', [], [])
  const body = 'version 1 (1 lines)\n1: ' + 'let a=1;'.repeat(25)
  for (const [id, content] of [
    ['a', body],
    ['b', body],
    ['c', body.replace('version 1', 'version 2')],
  ] as const) {
    view.append({ content: '', calls: [{ id, name: 'read', arguments: '{}' }] }, [
      { id, content, ok: true, access: 'read' },
    ])
  }
  const rows = view.snapshot().messages.filter((m) => m.role === 'tool')
  assert.equal(rows[0]!.content, body)
  assert.match(rows[1]!.content, /Same visible output.*"a"/)
  assert.match(rows[2]!.content, /version 2/)
})

test('large repeated outputs use an in-window reference that survives earlier rounds being evicted', async (t) => {
  // Charge references before eviction. Use a tighter window to actually evict
  // the original while still retaining multiple copies.
  const app = await boot([contextWindow(999)])
  t.after(app.fiber.dispose)
  const view = app.window.open('inspect', [], [])
  const content = 'source'.repeat(248)
  for (let i = 1; i <= 10; i++) {
    const id = String(i)
    view.append({ content: '', calls: [{ name: 'read', id, arguments: '{}' }] }, [
      { id, content, ok: true, access: 'read' },
    ])
  }
  const { messages, tokens } = view.snapshot()
  const tools = messages.filter((m) => m.role === 'tool')
  assert.ok(tools.length >= 2)
  assert.equal(tools[0]?.content, content)
  assert.ok(
    tools.slice(1).every((m) => m.content.length < 100 && m.content.includes(tools[0]?.id ?? '')),
  )
  assert.ok(tokens < 1000)
  assert.notEqual(tools[0]?.id, '1')
})

test('deduplicate a batch before clipping so its only complete copy stays visible', async (t) => {
  const app = await boot([contextWindow(1330)])
  t.after(app.fiber.dispose)
  const view = app.window.open('inspect', [], [])
  const content = '0123456789'.repeat(198)
  const calls = ['a', 'b', 'c', 'd'].map((id) => ({ name: 'read', id, arguments: '{}' }))
  view.append(
    { content: '', calls },
    calls.map(({ id }) => ({ id, content, ok: true, access: 'read' })),
  )
  const { messages, tokens } = view.snapshot()
  const shown = messages.filter((m) => m.role === 'tool')
  assert.equal(shown[0]!.content.length, content.length)
  assert.deepEqual(
    shown.map((m) => m.id),
    ['a', 'b', 'c', 'd'],
  )
  assert.ok(shown.slice(1).every((m) => m.content.includes('"a"')))
  assert.ok(estimate(messages) <= tokens && tokens <= 1330)
})

test('a repeated large output cannot evict unrelated evidence while the compact transcript fits', async (t) => {
  const app = await boot([contextWindow(1570)])
  t.after(app.fiber.dispose)
  const view = app.window.open('inspect', [], [])
  const output = 'different lines\n'.repeat(112)
  for (const [id, content] of [
    ['original', 'ground truth'],
    ['read-1', output],
    ['read-2', output],
    ['read-3', output],
  ] as const) {
    view.append({ content: '', calls: [{ id, name: 'read', arguments: '{}' }] }, [
      { id, content, ok: true, access: 'read' },
    ])
  }
  const { messages, tokens } = view.snapshot()
  assert.match(JSON.stringify(messages), /ground truth/)
  assert.equal(messages.filter((m) => m.content === output).length, 1)
  assert.equal(messages.filter((m) => m.role === 'tool').length, 4)
  assert.ok(estimate(messages) <= tokens && tokens <= 1570)
})
