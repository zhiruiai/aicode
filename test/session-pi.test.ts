import assert from 'node:assert/strict'
import { mkdtempDisposable, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { test } from 'node:test'
import { createHarness } from '../src/preset.ts'
import { interactive } from '../src/plugins/console.ts'
import { registerSessions } from '../src/plugins/tui/sessions.ts'

const head = {
  type: 'session',
  version: 3,
  id: 'pi-original',
  cwd: '/elsewhere/project',
  parentSession: 'private-parent.jsonl',
}
function message(
  id: string,
  parentId: string | null,
  role: string,
  content: unknown,
  stopReason?: string,
) {
  return { type: 'message', id, parentId, message: { role, content, stopReason } }
}
const text = (text: string) => ({ type: 'text', text })
async function fixture(root: string) {
  const dir = join(root, 'aicode-sessions')
  await mkdir(dir)
  const write = (items: unknown[]) =>
    writeFile(join(dir, 'pi.jsonl'), items.map((v) => JSON.stringify(v)).join('\n'))
  const ctx = await createHarness({
    root,
    plugins: [interactive('main')],
    model: {
      async complete() {
        throw Error('no model calls')
      },
    },
  })
  const remove = registerSessions(
    ctx,
    {
      async select() {
        return undefined
      },
      setDraft() {
        assert.fail('no draft')
      },
    },
    root,
    (s) => s.replaceAll('private-key', '[redacted]'),
  )
  return {
    ctx,
    write,
    dir,
    async [Symbol.asyncDispose]() {
      remove()
      await ctx.fiber.dispose()
    },
  }
}

test('Pi v3 imports the active chain only, applies context edits and keeps origin outside model context', async () => {
  await using temp = await mkdtempDisposable(join(tmpdir(), 'aicode-pi-'))
  await using src = await fixture(temp.path)
  const { sessions, dialog } = src.ctx
  await src.write([
    head,
    message('s', null, 'system', 'private-instructions'),
    message('q', 's', 'user', 'private-original'),
    message('old', 'q', 'assistant', [text('private-side-branch')], 'stop'),
    message(
      't',
      'q',
      'assistant',
      [text('private-tool-plan'), { type: 'toolCall', name: 'run', arguments: {} }],
      'toolUse',
    ),
    message('r', 't', 'toolResult', [text('private-output')]),
    message(
      'a',
      'r',
      'assistant',
      [{ type: 'thinking', thinking: 'private-thought' }, text('reply private-key')],
      'stop',
    ),
    {
      type: 'context_edit',
      id: 'e',
      parentId: 'a',
      targetId: 'q',
      replacement: { content: 'inspect' },
    },
    message('q2', 'e', 'user', 'private-omitted'),
    message('a2', 'q2', 'assistant', [text('private-unpaired')], 'stop'),
    { type: 'context_edit', id: 'o', parentId: 'a2', targetId: 'q2', replacement: null },
    message('q3', 'o', 'user', [{ type: 'image', data: 'private-image' }, text('second')]),
    message('a3', 'q3', 'assistant', [text('Bearer private-credential')], 'stop'),
    message('aborted', 'a3', 'user', 'private-cancelled'),
    message('err', 'aborted', 'assistant', [text('private-error')], 'error'),
    message('q4', 'err', 'user', 'private-unfinished'),
  ])
  const cwd = process.cwd()
  assert.match(await dialog.command('/import pi.jsonl migrated'), /Pi/)
  assert.deepEqual(sessions.history('migrated'), [
    { prompt: 'inspect', answer: 'reply [redacted]' },
    { prompt: 'second', answer: 'Bearer [redacted]' },
  ])
  assert.deepEqual(sessions.nodes('migrated', 1), [])
  await dialog.command('/name renamed')
  await dialog.command('/clone copied')
  await dialog.command('/fork child')
  assert.match(await dialog.command('/session'), /Pi .*pi-original.*\/elsewhere\/project/)
  assert.equal(process.cwd(), cwd)
  await dialog.command('/export safe.jsonl')
  assert.doesNotMatch(
    await readFile(join(src.dir, 'safe.jsonl'), 'utf8'),
    /private-|pi-original|elsewhere/,
  )
})

test('Pi v3 rejects broken ancestry, invalid metadata and orphaned turns without importing anything', async () => {
  await using temp = await mkdtempDisposable(join(tmpdir(), 'aicode-pi-'))
  await using src = await fixture(temp.path)
  const { sessions, dialog } = src.ctx
  const q = message('q', null, 'user', 'ask')
  const a = message('a', 'q', 'assistant', [text('answer')], 'stop')
  for (const data of [
    [{ ...head, version: 2 }, q, a],
    [{ ...head, cwd: '\x1b[2Jprivate-value' }, q, a],
    [head, q, a, { ...a, id: 'q' }],
    [head, q, a, { ...q, id: 'new', parentId: 'missing' }],
    [head, q, a, { ...q, id: 'new', parentId: 'new' }],
    [head, q],
    [head, q, { ...a, parentId: null }],
    [head, q, a, { ...head, id: 'second' }],
  ]) {
    await src.write(data)
    await assert.rejects(
      dialog.command('/import pi.jsonl bad'),
      (error) => !String(error).includes('private-'),
    )
    assert.equal(sessions.has('bad'), false)
    assert.equal(dialog.name, 'main')
  }
})
