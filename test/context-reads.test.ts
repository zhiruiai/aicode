import assert from 'node:assert/strict'
import { mkdtempDisposable, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { benchmarkReadHistory } from '../bench/read-history.ts'
import { createHarness, estimate } from '../src/index.ts'

const path = 'rates.ts'
const same = Array.from({ length: 40 }, (_, i) => 'export const tier' + i + ' = ' + i)
const version = (value: number) =>
  ['const rate = ' + value, ...same, 'export const cap = ' + value * 10].join('\n')

async function fixture(root: string, limit = 32000) {
  const app = await createHarness({
    root,
    contextTokens: limit,
    model: { complete: () => assert.fail('No model required') },
  })
  const view = app.window.open('Update the rates', [], [])
  const signal = new AbortController().signal
  async function read(revision: number, args: { path?: string; limit?: number } = {}, suffix = '') {
    await writeFile(join(root, args.path ?? path), version(revision))
    const call = { id: 'reused', name: 'read', arguments: JSON.stringify({ path, ...args }) }
    app.emit('agent/context', view.snapshot().messages, signal)
    const results = await app.tools.batch([call], signal)
    const result = results[0]!
    assert(result.ok)
    result.content += suffix
    view.append({ content: '', calls: [call], reasoning: 'preserved' }, results)
    return result.content
  }
  const outputs = () =>
    view
      .snapshot()
      .messages.filter((m) => m.role === 'tool')
      .map((m) => m.content)
  return { view, read, outputs, [Symbol.asyncDispose]: app.fiber.dispose }
}

test('only matching rows in superseded reads fold into the latest intact file', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'aicode-context-'))
  await using f = await fixture(dir.path)
  const original = await f.read(1)
  const failure = 'Error: keep this detail ' + 'x'.repeat(180)
  f.view.append({ content: '', calls: [{ id: 'bad', name: 'read', arguments: '{}' }] }, [
    { id: 'bad', ok: false, content: failure },
  ])
  const middle = await f.read(2, { path: './rates.ts' })
  const latest = await f.read(3)
  const results = f.outputs()
  for (const [index, raw, value] of [
    [0, original, 1],
    [2, middle, 2],
  ] as const) {
    const history = results[index]!
    assert.equal(history.split('\n')[0], raw.split('\n')[0])
    assert(history.includes('1: const rate = ' + value))
    assert(history.includes('42: export const cap = ' + value * 10))
    assert(history.includes(latest.split(' ')[1]!))
    assert(!history.includes('tier0'))
  }
  assert.equal(results[1], failure)
  assert.equal(results[3], latest)
  assert.equal(
    f.view.snapshot().messages.filter((m) => m.role === 'assistant' && m.reasoning === 'preserved')
      .length,
    3,
  )
})

test('partial reads, appended diagnostics and user corrections do not supersede full context', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'aicode-context-'))
  await using f = await fixture(dir.path)
  const original = await f.read(1)
  const partial = await f.read(2, { limit: 25 })
  const diagnostic = await f.read(3, {}, '\nTS2322: Check the return type')
  const unrelated = await f.read(5, { path: 'other.ts' })
  f.view.steer('Stop editing. Compare the previous values.')
  const current = await f.read(4)
  assert.deepEqual(f.outputs(), [original, partial, diagnostic, unrelated, current])
})

test('a custom read with identical bytes cannot inherit a redacted workspace receipt', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'aicode-context-'))
  await using f = await fixture(dir.path)
  const original = await f.read(1)
  f.view.snapshot().messages.at(-1)!.content = '[redacted]'
  const call = { id: 'other', name: 'read', arguments: JSON.stringify({ path }) }
  f.view.append({ content: '', calls: [call] }, [
    { id: call.id, ok: true, access: 'read', content: original },
  ])
  const latest = await f.read(2)
  assert.deepEqual(f.outputs(), ['[redacted]', original, latest])
})

test('reverted versions retain the exact reference owner even with reused IDs', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'aicode-context-'))
  await using f = await fixture(dir.path)
  const original = await f.read(1)
  await f.read(2)
  await f.read(1)
  const results = f.outputs()
  assert.equal(results[0], original)
  assert.match(results[2]!, /Same visible output.*#1/)
})

test('read projection is charged before eviction and keeps complete tool pairs', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'aicode-context-'))
  await using f = await fixture(dir.path, 1150)
  for (let i = 1; i <= 12; i++) await f.read(i)
  const { messages, tokens } = f.view.snapshot()
  assert(estimate(messages) <= tokens && tokens <= 1150)
  assert(f.outputs().length >= 3 && f.outputs().length < 12)
  const last = f.outputs().at(-1)!
  assert.match(last, /tier0/)
  for (const earlier of f.outputs().slice(0, -1)) assert(earlier.includes(last.split(' ')[1]!))
  for (let i = 2; i < messages.length; i += 2) {
    const assistant = messages[i]!
    const output = messages[i + 1]!
    assert(assistant.role === 'assistant' && output.role === 'tool')
    assert.equal(assistant.calls[0]!.id, output.id)
  }
})

test('offline iterative edits preserve current read evidence and use less input than rc.12 replay', async (t) => {
  t.mock.method(globalThis, 'fetch', () => assert.fail('Unexpected network request'))
  const result = await benchmarkReadHistory()
  assert.equal(result.requests, 14)
  assert.equal(result.reads + result.edits, result.requests - 1)
  assert(result.current > 0 && result.current < result.rc12Replay)
  assert.deepEqual(await benchmarkReadHistory(), result)
})
