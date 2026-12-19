import assert from 'node:assert/strict'
import { mkdtempDisposable, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createHarness, estimate, type ToolCall } from '../src/index.ts'

const paths = ['a.ts', 'b.ts']
const body = (n: number, key = 'a') =>
  [
    'export const ' + key + ' = ' + n,
    ...Array.from({ length: 32 }, (_, i) => '// unchanged row ' + i),
    '// end ' + n,
  ].join('\n')
const read = (path: string): ToolCall => ({
  id: path,
  name: 'read',
  arguments: JSON.stringify({ path }),
})
const rewrite = (path: string, n: number): ToolCall => ({
  id: path,
  name: 'edit',
  arguments: JSON.stringify({ path, whole: true, new: body(n, path[0]) }),
})

test('whole edits fold earlier matching rows without altering the requests or the latest reads', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'aicode-whole-window-'))
  for (const file of paths)
    await writeFile(join(dir.path, file), body(1, file[0]).replaceAll('\n', '\r\n'))
  const calls = [
    paths.map(read),
    paths.map((p) => rewrite(p, 2)),
    paths.map(read),
    paths.map((p) => rewrite(p, 3)),
  ]
  const original = structuredClone(calls)
  let index = 0
  let approvals = 0
  let earlier: string[] = []
  const app = await createHarness({
    root: dir.path,
    write: true,
    checkCode: true,
    focus: true,
    learn: false,
    approveFile: async () => {
      approvals++
      return true
    },
    model: {
      async complete({ messages }) {
        const results = messages.filter((m) => m.role === 'tool')
        assert.deepEqual(
          messages.filter((m) => m.role === 'assistant').map((m) => m.calls),
          original.slice(0, index),
        )
        if (index === 1) earlier = results.map((r) => r.content)
        if (index === 2) {
          for (const [i, path] of paths.entries()) {
            const folded = results[i]!.content
            const receipt = results[i + 2]!.content
            assert.match(receipt, /No new errors|Edited/)
            assert.match(folded, /Omitted lines.*edit/)
            assert.ok(folded.includes(receipt.match(/version ([a-f0-9]{16})/)![1]!))
            assert.ok(folded.includes('1: export const ' + path[0] + ' = 1'))
            assert.ok(folded.includes('34: // end 1'))
            assert.doesNotMatch(folded, /unchanged row/)
            assert.ok(estimate(folded) < estimate(earlier[i]))
          }
        }
        if (index === 3) {
          for (const [i, path] of paths.entries()) {
            const rows = body(2, path[0])
              .split('\n')
              .map((line, n) => n + 1 + ': ' + line)
            assert.deepEqual(results[i + 4]!.content.split('\n').slice(1), rows)
            assert.doesNotMatch(results[i]!.content, /edit/)
          }
        }
        return { content: 'ok', calls: calls[index++] ?? [] }
      },
    },
  })
  await using _closed = { [Symbol.asyncDispose]: app.fiber.dispose }
  await app.agent.run('Update a.ts and b.ts')
  assert.equal(approvals, 4)
  for (const path of paths)
    assert.equal(
      await readFile(join(dir.path, path), 'utf8'),
      body(3, path[0]).replaceAll('\n', '\r\n'),
    )
})

test('redaction after projection leaves no dangling reference or restored content', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'aicode-redacted-edit-'))
  await writeFile(join(dir.path, 'a.ts'), body(1))
  const calls = [[read('a.ts')], [rewrite('a.ts', 2)]]
  const app = await createHarness({
    root: dir.path,
    write: true,
    model: {
      async complete({ messages }) {
        const next = calls.shift()
        if (next) return { content: '', calls: next }
        const before = messages.find((m) => m.role === 'tool')!.content
        assert.match(before, /Omitted lines unavailable/)
        assert.doesNotMatch(before, /later edit|unchanged row/)
        return { content: 'ok', calls: [] }
      },
    },
  })
  await using _close = { [Symbol.asyncDispose]: app.fiber.dispose }
  app.on('agent/context', (messages) => {
    for (const m of messages)
      if (m.role === 'assistant') for (const c of m.calls) if (c.name === 'edit') c.arguments = '{}'
  })
  await app.agent.run('edit a.ts')
})

test('only intact, useful, approved whole edits within the same instruction can replace rows', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'aicode-rewrite-boundary-'))
  const path = 'a.ts'
  for (const mode of [
    'budget',
    'denied',
    'steer',
    'partial',
    'args',
    'result',
    'different',
    'hunk',
  ]) {
    const allow = mode !== 'denied'
    const contextTokens = mode === 'budget' ? 700 : 32000
    const app = await createHarness({
      root: dir.path,
      write: true,
      contextTokens,
      learn: false,
      approveFile: async () => allow,
      model: { complete: () => assert.fail('No model required') },
    })
    await using _closed = { [Symbol.asyncDispose]: app.fiber.dispose }
    await writeFile(join(dir.path, path), body(1))
    const view = app.window.open('Update a.ts', [], [])
    const signal = new AbortController().signal
    const invoke = async (call: ToolCall) => {
      app.emit('agent/context', view.snapshot().messages, signal)
      return (await app.tools.batch([call], signal))[0]!
    }
    const initial = read(path)
    if (mode === 'partial') initial.arguments = JSON.stringify({ path, limit: 20 })
    const first = await invoke(initial)
    assert.ok(first.ok)
    view.append({ content: '', calls: [initial] }, [first])
    if (mode === 'steer') view.steer('Keep the original for comparison.')
    const edit = rewrite(path, 2)
    if (mode === 'partial')
      edit.arguments = JSON.stringify({
        path,
        whole: true,
        version: first.content.split(' ')[1],
        new: body(2),
      })
    if (mode === 'different')
      edit.arguments = JSON.stringify({ path, whole: true, new: 'export const b = 1' })
    if (mode === 'hunk') edit.arguments = JSON.stringify({ path, old: 'a = 1', new: 'a = 2' })
    const second = await invoke(edit)
    assert.equal(second.ok, allow, mode + ' ' + second.content)
    if (mode === 'args') edit.arguments = '{}'
    if (mode === 'result') second.content = '[redacted]'
    view.append({ content: '', calls: [edit] }, [second])
    const { messages, tokens } = view.snapshot()
    assert.ok(estimate(messages) <= tokens && tokens <= contextTokens)
    const results = messages.filter((m) => m.role === 'tool')
    if (mode === 'budget') {
      assert.equal(results.length, 2)
      assert.match(results[0]!.content, /Omitted lines.*edit/)
      const full = messages.map((m) => (m === results[0] ? { ...m, content: first.content } : m))
      assert.ok(estimate(full) > contextTokens)
      assert.ok((await invoke(rewrite(path, 3))).ok)
      continue
    }
    assert.deepEqual(
      results.map((m) => m.content),
      [first.content, second.content],
      mode,
    )
    if (mode === 'args' || mode === 'result') {
      const next = await invoke(rewrite(path, 3))
      assert.equal(next.ok, false)
      assert.match(next.content, /needs version/)
    }
  }
})
