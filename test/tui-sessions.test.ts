import assert from 'node:assert/strict'
import { link, mkdir, mkdtempDisposable, readFile, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { setTimeout as wait } from 'node:timers/promises'
import { test } from 'node:test'
import { boot } from '../src/core/index.ts'
import { interactive } from '../src/plugins/console.ts'
import { database, sessions } from '../src/plugins/state.ts'
import { permissions, toolkit } from '../src/plugins/tools.ts'
import { registerSessions } from '../src/plugins/tui/sessions.ts'
import { createHarness } from '../src/preset.ts'
import { tui } from '../src/plugins/tui/index.ts'

async function terminal(root = process.cwd()) {
  const ctx = await boot([database(), sessions, permissions(), toolkit(), interactive('main')])
  const { dialog } = ctx
  const selections: RegExp[] = []
  let draft = ''
  const dispose = registerSessions(
    ctx,
    {
      async select(_title, labels) {
        const pattern = selections.shift()
        if (!pattern) return
        const index = labels.findIndex((label) => pattern.test(label))
        assert.notEqual(index, -1, 'Missing ' + pattern + ' in ' + labels.join(', '))
        return index
      },
      setDraft(text) {
        draft = text
      },
    },
    root,
    (text) => text.replaceAll('test-secret', '[redacted]'),
  )
  return {
    ctx,
    dialog,
    selections,
    get draft() {
      return draft
    },
    send: (prompt: string, answer: string) =>
      ctx.sessions.turn(dialog.name, prompt, async () => ({ answer })),
    async [Symbol.asyncDispose]() {
      dispose()
      await ctx.fiber.dispose()
    },
  }
}

test('interactive fork restores the selected question for editing and tree can resume after a reply', async () => {
  await using ui = await terminal()
  const { dialog, ctx, selections } = ui
  await ui.send('question one', 'answer one')
  await ui.send('question two', 'answer two')
  await ui.send('question three', 'answer three')
  await dialog.command('/fork')
  assert.equal(dialog.name, 'main')
  selections.push(/question two/)
  await dialog.command('/fork')
  const branch = dialog.name
  assert.notEqual(branch, 'main')
  assert.equal(ui.draft, 'question two')
  assert.equal(ctx.sessions.revision(branch), 1)
  await ui.send('new question two', 'new reply')
  selections.push(/main/, /answer two/)
  await dialog.command('/tree')
  assert.notEqual(dialog.name, branch)
  assert.notEqual(dialog.name, 'main')
  assert.deepEqual(
    ctx.sessions.history(dialog.name).map((x) => x.prompt),
    ['question one', 'question two'],
  )
  assert.equal(ctx.sessions.revision('main'), 3)
  assert.equal(ctx.sessions.history(branch)[1]?.answer, 'new reply')
  assert.match(await dialog.command('/session'), /main/)
})

test('clone starts a separate tree and naming keeps both the ancestry and old fork syntax', async () => {
  await using ui = await terminal()
  const { dialog, ctx, selections } = ui
  await ui.send('initial', 'answer')
  await dialog.command('/fork child')
  await dialog.command('/name new child')
  assert.equal(dialog.name, 'new child')
  assert.equal(ctx.sessions.has('child'), false)
  assert.match(await dialog.command('/session'), /main/)
  await assert.rejects(dialog.command('/name main'), /exists/)
  await dialog.command('/clone independent')
  assert.equal(dialog.name, 'independent')
  assert.deepEqual(ctx.sessions.tree('independent'), [{ name: 'independent', turns: 1 }])
  selections.push(/initial/)
  await dialog.command('/fork')
  const empty = dialog.name
  assert.equal(ctx.sessions.revision(empty), 0)
  assert.equal(ui.draft, 'initial')
  await dialog.command('/switch main')
  await dialog.command('/switch ' + empty)
  assert.equal(dialog.name, empty)
  await assert.rejects(dialog.command('/new ' + empty), /存在/)
})

test('JSONL round trips every turn without secrets or replacement, static HTML escapes content', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'aicode-transfer-'))
  await using ui = await terminal(dir.path)
  const { dialog, ctx } = ui
  await ui.send('line 1\nline 2', '<script>alert("test-secret")</script>')
  for (let i = 1; i <= 65; i++) await ui.send('问题 ' + i, '答')
  assert.match(await dialog.command('/export 聊天.jsonl'), /aicode-sessions\/聊天.jsonl/)
  const file = join(dir.path, 'aicode-sessions', '聊天.jsonl')
  const data = await readFile(file, 'utf8')
  assert.equal(data.trim().split('\n').length, 66)
  assert.ok(!data.includes('test-secret'))
  await dialog.command('/export talk.html')
  const html = await readFile(join(dir.path, 'aicode-sessions', 'talk.html'), 'utf8')
  assert.match(html, /&lt;script&gt;/)
  assert.doesNotMatch(html, /test-secret|<script>/)
  await ui.send('new turn', 'new reply')
  await assert.rejects(dialog.command('/export 聊天.jsonl'))
  assert.equal(await readFile(file, 'utf8'), data)
  await assert.rejects(dialog.command('/import 聊天.jsonl main'))
  assert.equal(ctx.sessions.revision('main'), 67)
  await dialog.command('/import 聊天.jsonl restored')
  assert.equal(dialog.name, 'restored')
  assert.equal(ctx.sessions.revision('restored'), 66)
  assert.deepEqual(ctx.sessions.range('restored', 0, 1), [
    { prompt: 'line 1\nline 2', answer: '<script>alert("[redacted]")</script>' },
  ])
  assert.equal(ctx.sessions.history('restored').at(-1)?.prompt, '问题 65')
})

test('transfer rejects sensitive paths, linked data and malformed JSONL without changing sessions', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'aicode-transfer-safety-'))
  const folder = join(dir.path, 'aicode-sessions')
  await mkdir(folder)
  await using ui = await terminal(dir.path)
  const { dialog, ctx } = ui
  await ui.send('task', 'answer')
  const good = JSON.stringify({ prompt: 'one', answer: 'ok' })
  await writeFile(join(dir.path, 'outside.jsonl'), good)
  await link(join(dir.path, 'outside.jsonl'), join(folder, 'linked.jsonl'))
  for (const name of [
    '../outside.jsonl',
    '..\\outside.jsonl',
    '/outside.jsonl',
    'C:\\outside.jsonl',
    '.env.jsonl',
    'con.jsonl',
    'bad:key.jsonl',
  ]) {
    await assert.rejects(dialog.command('/import ' + name), /安全文件名/)
    await assert.rejects(dialog.command('/export ' + name), /安全文件名/)
  }
  await assert.rejects(dialog.command('/import linked.jsonl'), /link/i)
  await assert.rejects(dialog.command('/import report.html'), /JSONL/)
  const bad = join(folder, 'bad.jsonl')
  for (const second of [
    'not-json test-secret',
    JSON.stringify({ prompt: 'two', answer: 'no', tools: [] }),
    JSON.stringify({ prompt: 'two', answer: '' }),
    JSON.stringify({ prompt: '\x1b[2Junsafe', answer: 'bad' }),
  ]) {
    await writeFile(bad, good + '\n' + second)
    await assert.rejects(
      dialog.command('/import bad.jsonl destination'),
      (err) => !String(err).includes('test-secret'),
    )
    assert.equal(ctx.sessions.has('destination'), false)
    assert.equal(dialog.name, 'main')
  }
  await writeFile(bad, 'a'.repeat(1024 * 1024 + 1))
  await assert.rejects(dialog.command('/import bad.jsonl'), /1 MiB/)
  assert.deepEqual(ctx.sessions.list(), [{ name: 'main', turns: 1 }])
})

test('a linked transfer directory cannot redirect reads or exports outside the workspace', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'aicode-transfer-link-'))
  const root = join(dir.path, 'root')
  const other = join(dir.path, 'outside')
  await mkdir(root)
  await mkdir(other)
  await symlink(other, join(root, 'aicode-sessions'), 'junction')
  await writeFile(join(other, 'x.jsonl'), '{"prompt":"task","answer":"private"}')
  await using ui = await terminal(root)
  await ui.send('task', 'answer')
  await assert.rejects(ui.dialog.command('/import x.jsonl'), /link/i)
  await assert.rejects(ui.dialog.command('/export y.jsonl'), /link/i)
  await assert.rejects(readFile(join(other, 'y.jsonl')), { code: 'ENOENT' })
})

test('TUI can pick the very first question of an older page without sending or losing it', async (t) => {
  const input = Object.assign(new PassThrough(), {
    isRaw: false,
    setRawMode(value: boolean) {
      this.isRaw = value
    },
  })
  const output = Object.assign(new PassThrough(), { columns: 100, rows: 28 })
  let shown = ''
  output.setEncoding('utf8').on('data', (text) => {
    shown += text
  })
  const ui = tui({
    root: process.cwd(),
    access: 'read',
    model: 'fixture',
    persistent: false,
    filter: () => ({ mask: (s) => s, chunk: (s) => s ?? '' }),
  })
  const app = await createHarness({
    model: {
      async complete() {
        throw Error('unexpected model request')
      },
    },
    plugins: [interactive('main'), ui.plugin],
  })
  const stop = new AbortController()
  t.after(async () => {
    stop.abort()
    await app.fiber.dispose()
  })
  for (let i = 1; i <= 54; i++)
    await app.sessions.turn('main', 'question-' + i, async () => ({ answer: 'reply ' + i }))
  const done = ui.run(stop.signal, input, output)
  async function enter(command: string, lookFor: string) {
    shown = ''
    input.write(command + '\r')
    for (let i = 0; i < 150 && !shown.includes(lookFor); i++) await wait(20)
    assert.ok(shown.includes(lookFor), 'terminal expected ' + lookFor)
  }
  try {
    await enter('/fork', '选择分支起点')
    await enter('更早', 'question-1')
    await enter('question-1', '已创建分支')
    assert.notEqual(app.dialog.name, 'main')
    assert.equal(app.sessions.revision(app.dialog.name), 0)
    assert.ok(shown.includes('question-1'))
    assert.equal(app.sessions.revision('main'), 54)
  } finally {
    stop.abort()
    await done
  }
  assert.equal(app.dialog.commands().includes('/tree'), false)
  await assert.rejects(app.dialog.command('/fork'), /参数/)
})

test('a picker cannot fork a different session reused under the same name and revision', async () => {
  await using ui = await terminal()
  await ui.send('question', 'first')
  ui.selections.push(/question/)
  const pending = ui.dialog.command('/fork')
  ui.ctx.sessions.rename('main', 'renamed')
  ui.ctx.sessions.import('main', [{ prompt: 'unrelated', answer: 'second' }])
  await assert.rejects(pending, /变化/)
  assert.equal(ui.dialog.name, 'main')
  assert.equal(ui.ctx.sessions.list().length, 2)
})

test('a conflicting terminal plugin cannot leave partially registered session commands', async (t) => {
  const ctx = await boot([database(), sessions, permissions(), toolkit(), interactive('test')])
  t.after(ctx.fiber.dispose)
  const remove = ctx.dialog.add('session', 'another command', () => 'owned')
  const before = ctx.dialog.commands()
  assert.throws(
    () =>
      registerSessions(
        ctx,
        {
          async select() {
            return undefined
          },
          setDraft() {},
        },
        process.cwd(),
        (s) => s,
      ),
    /duplicate/,
  )
  assert.deepEqual(ctx.dialog.commands(), before)
  assert.equal(await ctx.dialog.command('/session'), 'owned')
  await assert.rejects(ctx.dialog.command('/fork'), /参数/)
  remove()
})

test('sanitizing a terminal control must not reconstruct a configured secret in exported text', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'aicode-sanitize-'))
  await using ui = await terminal(dir.path)
  await ui.send('question', 'test-\x07secret')
  await ui.dialog.command('/export protected.jsonl')
  const body = await readFile(join(dir.path, 'aicode-sessions', 'protected.jsonl'), 'utf8')
  assert.equal(JSON.parse(body).answer, '[redacted]')
})
