import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import { stripVTControlCharacters } from 'node:util'
import { mkdtempDisposable, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { createHarness, interactive, type Model } from '../src/index.ts'
import { commandPreview, printable } from '../src/plugins/terminal.ts'
import { Editor } from '../src/plugins/tui/editor.ts'
import { tui, type TuiOptions } from '../src/plugins/tui/index.ts'
import { Screen } from '../src/plugins/tui/screen.ts'

async function until(ok: () => boolean) {
  for (let i = 0; i < 150; i++) {
    if (ok()) return
    await wait(20)
  }
  throw Error('Timed out waiting for terminal')
}

async function start(
  root: string,
  model: Model,
  allow?: string[][],
  options: Partial<TuiOptions> & { checkCode?: boolean; testFirst?: boolean } = {},
  tasks = false,
) {
  const input = Object.assign(new PassThrough(), {
    isRaw: false,
    setRawMode(flag: boolean) {
      input.isRaw = flag
      return this
    },
  })
  const output = Object.assign(new PassThrough(), { columns: 90, rows: 26 })
  let raw = ''
  output.setEncoding('utf8').on('data', (chunk) => {
    raw += chunk
  })
  const ui = tui({ root, model: 'fixture', access: 'write', persistent: false, ...options })
  const app = await createHarness({
    root,
    model,
    write: true,
    checkCode: options.checkCode,
    testFirst: options.testFirst,
    tasks,
    allow,
    approveCommand: ui.approveCommand,
    approveFile: ui.approveFile,
    plugins: [interactive('test'), ui.plugin],
  })
  const stop = new AbortController()
  const done = ui.run(stop.signal, input, output)
  const contains = (part: string) => stripVTControlCharacters(raw).includes(part)
  return {
    input,
    output,
    app,
    contains,
    raw: () => raw,
    wait: (part: string) => until(() => contains(part)),
    async [Symbol.asyncDispose]() {
      stop.abort()
      await done
      await app.fiber.dispose()
      assert.equal(input.isRaw, false)
      assert.ok(raw.includes('\x1b[?1049l'))
    },
  }
}

test('interactive UI supports Chinese, grapheme editing, safe paste, resizing, scroll and history', async () => {
  const prompts: string[] = []
  await using term = await start(process.cwd(), {
    async complete({ messages, onText }) {
      prompts.push(messages.at(-1)!.content)
      onText('第一行\u001b]52;c;bad\u0007')
      return { content: '第一行', calls: [] }
    },
  })
  assert.equal(term.input.isRaw, true)
  term.input.write('\x1b[200~中文\n问题👩‍💻\x1b[201~\x7f')
  assert.deepEqual(prompts, [])
  term.input.write('\r')
  await term.wait('第一行')
  assert.deepEqual(prompts, ['中文\n问题'])
  assert.ok(!term.raw().includes('\x1b]52'))
  term.output.columns = 31
  term.output.rows = 9
  term.output.emit('resize')
  term.input.write('\x1b[A\x1b[5~\x1b[6~')
  await term.wait('问题')
  term.output.rows = 35
  term.output.columns = 90
  term.output.emit('resize')
  term.input.write('\x15/he\t\r')
  await term.wait('/sessions')
  assert.equal(prompts.length, 1)
})

test('interactive write defers to an explicit decision, ignores pasted approval and restores the screen', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'aicode-tui-'))
  const file = join(dir.path, 'main.ts')
  await writeFile(file, 'old')
  let n = 0
  await using term = await start(dir.path, {
    async complete() {
      n++
      if (n % 2 === 0) return { content: 'answer-' + n, calls: [] }
      return {
        content: '',
        calls: [
          {
            name: 'edit',
            id: 'x',
            arguments: JSON.stringify({ path: 'main.ts', old: 'old', new: 'new' }),
          },
        ],
      }
    },
  })
  term.input.write('fix\r')
  await term.wait('+new')
  assert.equal(await readFile(file, 'utf8'), 'old')
  term.input.write('\x1b[200~y\x1b[201~n')
  await term.wait('answer-2')
  assert.equal(await readFile(file, 'utf8'), 'old')
  const prev = term.raw().length
  term.input.write('retry\r')
  await until(() => term.raw().slice(prev).includes('+new'))
  term.input.write('\x1b[19~')
  await term.wait('answer-4')
  assert.equal(await readFile(file, 'utf8'), 'new')
})

test('cancel in-flight turns without ending the session', async () => {
  let n = 0
  await using term = await start(process.cwd(), {
    async complete({ signal }) {
      if (!n++)
        await new Promise((_, reject) =>
          signal.addEventListener('abort', () => reject(signal.reason)),
        )
      return { content: 'recovered', calls: [] }
    },
  })
  term.input.write('task\r')
  await until(() => n === 1)
  term.input.write('\x03')
  await term.wait('已取消')
  term.input.write('next\r')
  await term.wait('recovered')
  assert.equal(term.app.sessions.history('test').length, 1)
})

test('command reviews show lossless argv and deny Enter and confirmation in a hidden dialog', async () => {
  const args = ['--version', 'a\u202eb', '中文\u200b\u009b\u2028\ufeff', '\u{e0001}\n"\\', '']
  const argv = [process.execPath, ...args]
  const preview = commandPreview(argv)
  assert.deepEqual(JSON.parse(printable(preview)), argv)
  assert.match(preview, /中文\\u200b\\u009b\\u2028\\ufeff/)
  const outcomes: string[] = []
  await using term = await start(
    process.cwd(),
    {
      async complete({ messages }) {
        const last = messages.at(-1)
        if (last?.role === 'tool') {
          outcomes.push(last.content)
          return { content: 'decision-' + outcomes.length, calls: [] }
        }
        return {
          content: '',
          calls: [
            {
              name: 'run',
              id: 'run',
              arguments: JSON.stringify({ program: process.execPath, args }),
            },
          ],
        }
      },
    },
    [argv],
  )
  for (const key of ['\r', '\n', '\x1b[19~']) {
    const from = term.raw().length
    term.input.write('check\r')
    await until(() => term.raw().slice(from).includes('a\\u202eb'))
    if (key === '\x1b[19~') {
      term.output.columns = 12
      term.output.rows = 4
      term.output.emit('resize')
    }
    term.input.write(key)
    term.output.columns = 90
    term.output.rows = 26
    term.output.emit('resize')
    await term.wait('decision-' + (outcomes.length + 1))
    assert.match(outcomes.at(-1) ?? '', /denied by operator/)
  }
})

test('paging down at the bottom preserves all visible rows', () => {
  const out = Object.assign(new PassThrough(), { columns: 100, rows: 24 })
  let raw = ''
  out.setEncoding('utf8').on('data', (chunk) => {
    raw += chunk
  })
  const screen = new Screen(out, 'mono')
  const view = {
    title: 'test',
    hint: '',
    status: '',
    editor: new Editor(),
    expanded: false,
    blocks: Array.from({ length: 19 }, (_, i) => ({ tone: 'text' as const, text: 'item ' + i })),
  }
  screen.scroll -= out.rows - 8
  screen.draw(view)
  assert.equal(raw.match(/item /g)?.length, 19)
  assert.equal(screen.scroll, 0)
})

test('Ctrl+W handles long words and cursor movement respects newly joined graphemes', () => {
  const editor = new Editor()
  const long = 'a'.repeat(32000)
  editor.paste(long + ' end  ')
  editor.edit(undefined, { name: 'w', ctrl: true })
  assert.equal(editor.text, long + ' ')
  editor.edit(undefined, { name: 'w', ctrl: true })
  assert.equal(editor.text, '')
  editor.paste('👩💻')
  editor.edit(undefined, { name: 'left' })
  editor.paste('\u200d')
  assert.equal(editor.cursor, editor.text.length)
  editor.edit(undefined, { name: 'backspace' })
  assert.equal(editor.text, '')
})

test('changing model and inspecting local status never calls the provider', async () => {
  let name = 'fixture'
  const called: string[] = []
  await using term = await start(
    process.cwd(),
    {
      async complete() {
        called.push(name)
        return { content: 'OK from ' + name, calls: [] }
      },
    },
    undefined,
    {
      switchModel(value) {
        name = value || 'fixture'
        return name
      },
    },
  )
  term.input.write('/model local-next\r')
  await term.wait('模型 · local-next')
  term.input.write('/status\r')
  await term.wait('任务统计')
  assert.deepEqual(called, [])
  term.input.write('ping\r')
  await term.wait('OK from local-next')
  term.input.write('/model default\r')
  await term.wait('模型 · fixture')
  assert.deepEqual(called, ['local-next'])
})

test('a busy TUI queues prompts in order, keeps an unsent draft and never queues commands', async () => {
  const release = Promise.withResolvers<void>()
  const prompts: string[] = []
  await using term = await start(process.cwd(), {
    async complete({ messages }) {
      prompts.push(messages.at(-1)!.content.split('Current request:\n').at(-1)!)
      if (prompts.length === 1) await release.promise
      return { content: 'result-' + prompts.length, calls: [] }
    },
  })
  term.input.write('first\r')
  await until(() => prompts.length === 1)
  term.input.write('second\rthird\r/new other\r')
  release.resolve()
  await term.wait('result-3')
  assert.deepEqual(prompts, ['first', 'second', 'third'])
  assert.equal(term.app.dialog.name, 'test')
  term.input.write('\x15draft')
  await term.wait('draft')
})

test('aborting pauses queued work, preserves session and retries only on explicit request', async () => {
  const prompts: string[] = []
  await using term = await start(process.cwd(), {
    async complete({ messages, signal }) {
      prompts.push(messages.at(-1)!.content)
      if (prompts.length === 1)
        await new Promise((_, reject) =>
          signal.addEventListener('abort', () => reject(signal.reason)),
        )
      return { content: 'resumed', calls: [] }
    },
  })
  term.input.write('initial\r')
  await until(() => prompts.length === 1)
  term.input.write('hold\rdiscard\r/drop 2\r\x03')
  await term.wait('已暂停')
  term.input.write('/switch wrong\r')
  await term.wait('队列尚有任务')
  assert.deepEqual(prompts, ['initial'])
  term.input.write('/retry\r')
  await term.wait('已恢复上次任务')
  term.input.write('\x15/resume\r')
  await term.wait('resumed')
  assert.deepEqual(prompts, ['initial', 'hold'])
})

test('completion picker filters eligible paths and never submits a selection', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'aicode-picker-'))
  for (const path of ['tool-a.ts', 'tool-b.ts', '.env']) await writeFile(join(dir.path, path), '')
  const prompts: string[] = []
  await using term = await start(dir.path, {
    async complete({ messages }) {
      prompts.push(messages.at(-1)!.content)
      return { content: 'file-ok', calls: [] }
    },
  })
  term.input.write('读 @tool\t')
  await term.wait('选择文件')
  assert.equal(term.contains('.env'), false)
  term.input.write('b\r')
  await term.wait('@tool-b.ts')
  assert.deepEqual(prompts, [])
  term.input.write('\r')
  await term.wait('file-ok')
  assert.deepEqual(prompts, ['读 @tool-b.ts'])
})

test('session browser restores drafts per session and history search fills without sending', async () => {
  await using term = await start(process.cwd(), {
    async complete() {
      return { content: 'answer alpha', calls: [] }
    },
  })
  term.input.write('alpha task\r')
  await term.wait('answer alpha')
  term.input.write('/fork beta\r')
  await until(() => term.app.dialog.name === 'beta')
  term.input.write('draft B\x13')
  await term.wait('切换会话')
  term.input.write('test\r')
  await until(() => term.app.dialog.name === 'test')
  term.input.write('draft A\x13beta\r')
  await until(() => term.app.dialog.name === 'beta')
  const before = term.raw().length
  term.output.emit('resize')
  assert.ok(term.raw().slice(before).includes('draft B'))
  term.input.write('\x12alpha\r')
  await term.wait('已填入历史输入')
  assert.equal(term.app.sessions.history('beta').length, 1)
})

test('tool inspector and search open a read-only view, Esc restores the draft', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'aicode-details-'))
  await writeFile(join(dir.path, 'readme.md'), 'visited details')
  let step = 0
  await using term = await start(dir.path, {
    async complete() {
      if (step++ === 0)
        return {
          content: '',
          calls: [{ id: 'z', name: 'read', arguments: '{"path":"readme.md"}' }],
        }
      return { content: 'I checked the text', calls: [] }
    },
  })
  term.input.write('inspect\r')
  await term.wait('I checked the text')
  assert.equal(term.contains('visited details'), false)
  term.input.write('keep me\x14')
  await term.wait('工具与检查')
  term.input.write('\r')
  await term.wait('visited details')
  term.input.write('ignored\r')
  assert.equal(step, 2)
  const beforeEscape = term.raw().length
  term.input.write('\x1b')
  await until(() => term.raw().slice(beforeEscape).includes('keep me'))
  term.input.write('\x06checked')
  await term.wait('查找记录')
  term.input.write('\r')
  await term.wait('查看记录')
  const beforeReturn = term.raw().length
  term.input.write('\x1b')
  await until(() => term.raw().slice(beforeReturn).includes('keep me'))
  term.input.write('\r')
  await until(() => term.app.sessions.history('test').length === 2)
  assert.equal(term.app.sessions.history('test')[1]!.prompt, 'keep me')
})

test('when a review interrupts typing plain y cannot approve, only F8 allows one operation', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'aicode-guard-'))
  const file = join(dir.path, 'app.ts')
  await writeFile(file, 'old')
  const gate = Promise.withResolvers<void>()
  let step = 0
  await using term = await start(dir.path, {
    async complete() {
      if (step++) return { content: 'saved change', calls: [] }
      await gate.promise
      return {
        content: '',
        calls: [{ name: 'edit', id: 'a', arguments: '{"path":"app.ts","old":"old","new":"new"}' }],
      }
    },
  })
  term.input.write('fix\r')
  await until(() => step === 1)
  term.input.write('draft read')
  gate.resolve()
  await term.wait('+new')
  term.input.write('y\x19')
  await wait(80)
  assert.equal(await readFile(file, 'utf8'), 'old')
  term.input.write('\x1b[200~\x1b[19~\x1b[201~\x1b[19~\x1b[201~')
  await wait(80)
  assert.equal(await readFile(file, 'utf8'), 'old')
  term.input.write('\x1b[19~')
  await term.wait('saved change')
  assert.equal(await readFile(file, 'utf8'), 'new')
  term.input.write('\x15/diff\r')
  await term.wait('文件审批记录')
  const before = term.raw().length
  term.input.write('\r')
  await until(() => term.raw().slice(before).includes('+new'))
})

test('command palette only fills, clear keeps stored exchanges, explicit copy never interprets output controls', async () => {
  const answer = 'copied 文本'
  await using term = await start(process.cwd(), {
    async complete() {
      return { content: answer, calls: [] }
    },
  })
  term.input.write('sample\r')
  await term.wait('copied 文本')
  const clipboard = '\x1b]52;c;' + Buffer.from(answer).toString('base64') + '\x07'
  assert.ok(!term.raw().includes(clipboard))
  term.input.write('\x10copy\r')
  await term.wait('已填入命令')
  assert.ok(!term.raw().includes(clipboard))
  term.input.write('\r')
  await until(() => term.raw().includes(clipboard))
  term.input.write('/clear\r')
  await term.wait('已清屏')
  assert.equal(term.app.sessions.history('test').length, 1)
  term.input.write('/keys\r')
  await term.wait('快捷键')
})

test('terminal masks configured secrets across streamed chunks, history and tool details', async (t) => {
  const old = process.env.AICODE_API_KEY
  t.after(() => {
    if (old === undefined) delete process.env.AICODE_API_KEY
    else process.env.AICODE_API_KEY = old
  })
  const secret = 'synthetic-' + crypto.randomUUID()
  process.env.AICODE_API_KEY = secret
  await using dir = await mkdtempDisposable(join(tmpdir(), 'aicode-private-'))
  await writeFile(join(dir.path, 'notes.md'), secret)
  let step = 0
  await using term = await start(dir.path, {
    async complete({ onText }) {
      if (!step++)
        return { content: '', calls: [{ name: 'read', id: 'x', arguments: '{"path":"notes.md"}' }] }
      onText(secret.slice(0, 15))
      await wait(60)
      onText(secret.slice(15))
      await wait(60)
      return { content: 'ok ' + secret, calls: [] }
    },
  })
  term.input.write('read\r')
  await term.wait('ok ')
  term.input.write('\x0f/log\r')
  await term.wait('ok [redacted]')
  assert.equal(term.contains(secret.slice(0, 15)), false)
  assert.equal(term.contains(secret.slice(15)), false)
})

test('Enter while file discovery is pending cannot send an incomplete request', async () => {
  let calls = 0
  await using term = await start(process.cwd(), {
    async complete() {
      calls++
      return { content: 'unexpected', calls: [] }
    },
  })
  term.input.write('inspect @src\t\r')
  await wait(90)
  assert.equal(calls, 0)
})

test('a hidden editor cannot send, run slash commands or confirm a menu', async () => {
  let calls = 0
  await using term = await start(process.cwd(), {
    async complete() {
      calls++
      return { content: 'result', calls: [] }
    },
  })
  term.input.write('/new other')
  term.output.columns = 12
  term.output.rows = 4
  term.output.emit('resize')
  term.input.write('\r')
  await wait(45)
  assert.equal(term.app.dialog.name, 'test')
  term.input.write('unexpected\r')
  await wait(45)
  assert.equal(calls, 0)
  const marker = term.raw().length
  term.output.columns = 92
  term.output.rows = 24
  term.output.emit('resize')
  assert.ok(term.raw().slice(marker).includes('/new other'))
})

test('an oversized CRLF paste is rejected as a unit instead of submitting a prefix', async () => {
  const prompts: string[] = []
  await using term = await start(process.cwd(), {
    async complete({ messages }) {
      prompts.push(messages.at(-1)!.content)
      return { content: 'ok', calls: [] }
    },
  })
  term.input.write('keep\x1b[200~' + 'a\r\n'.repeat(10923) + 'END\x1b[201~')
  term.output.emit('resize')
  assert.ok(term.contains('粘贴内容过长'))
  await wait(30)
  term.input.write('\r')
  await until(() => prompts.length === 1)
  assert.deepEqual(prompts, ['keep'])
})

test('Enter steers the next model step with the tool result, Ctrl+Q waits for a separate turn', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'aicode-directions-'))
  await writeFile(join(dir.path, 'example.ts'), 'export const n = 1')
  const gate = Promise.withResolvers<void>()
  const requests: { role: string; content: string }[][] = []
  await using term = await start(dir.path, {
    async complete({ messages }) {
      requests.push(messages.map(({ role, content }) => ({ role, content })))
      if (requests.length === 1) {
        await gate.promise
        return {
          content: '',
          calls: [{ id: 'a', name: 'read', arguments: '{"path":"example.ts"}' }],
        }
      }
      return { content: 'reply-' + requests.length, calls: [] }
    },
  })
  term.input.write('task-A\r')
  await until(() => requests.length === 1)
  term.input.write('follow-C\x11steer-B\r')
  gate.resolve()
  await term.wait('reply-2')
  assert.deepEqual(
    requests[1]!.slice(-2).map((m) => m.role),
    ['tool', 'user'],
  )
  assert.match(requests[1]!.at(-2)!.content, /export const n/)
  assert.match(requests[1]!.at(-1)!.content, /steer-B/)
  assert.doesNotMatch(JSON.stringify(requests[1]), /follow-C/)
  await term.wait('reply-3')
  const saved = term.app.sessions.export('test')
  assert.equal(saved.length, 2)
  assert.match(saved[0]!.prompt, /steer-B/)
  assert.equal(saved[1]!.prompt, 'follow-C')
})

test('Cordis UI actions can show searchable choices, masked input, status and widgets; exit unwinds pending prompts', async () => {
  await using term = await start(process.cwd(), {
    async complete() {
      throw Error('unexpected model call')
    },
  })
  const ui = term.app.ui
  const clear = ui.setWidget('lint', ['quality-panel'])
  ui.setStatus('progress', 'docs-ready')
  term.app.dialog.add('project', '示例插件', async () => {
    const i = await ui.select('选择环境', ['example-one', 'example-two'])
    if (i === undefined) return 'closed'
    const token = await ui.input('输入私密值', { secret: true })
    return token === 'sample-token' ? 'selected #' + i : 'cancelled'
  })
  await term.wait('quality-panel')
  await term.wait('docs-ready')
  clear()
  term.input.write('/project\r')
  await term.wait('选择环境')
  term.input.write('two\r')
  await term.wait('输入私密值')
  term.input.write('sample-token')
  await wait(60)
  assert.equal(term.contains('sample-token'), false)
  term.input.write('\r')
  await term.wait('selected #1')
  term.input.write('/project\r')
  await wait(40)
  term.input.write('\x1b')
  await term.wait('closed')
  term.input.write('/project\r')
})

test('settings switch key profiles; plugin shortcuts invoke dialogs and detach, never bypass reserved inputs', async () => {
  await using term = await start(process.cwd(), {
    async complete() {
      throw Error('unexpected model call')
    },
  })
  term.input.write('/settings\r')
  await term.wait('终端设置')
  term.input.write('键位\r')
  await term.wait('选择键位')
  term.input.write('pi\r')
  await term.wait('当前键位 · Pi')
  term.input.write('\x10')
  await term.wait('模型')
  term.input.write('\x1b')
  await wait(600)
  const ui = term.app.ui
  assert.throws(() => ui.registerShortcut('f8', '/keys'))
  assert.throws(() => ui.registerShortcut('ctrl+c', '/keys'))
  const remove = ui.registerShortcut('alt+b', '/status')
  term.input.write('\x1bb')
  await term.wait('任务统计')
  remove()
  const mark = term.raw().length
  term.input.write('\x1bb')
  await wait(60)
  assert.ok(!term.raw().slice(mark).includes('任务统计'))
})

test('local bang commands require the existing approval and only ! sends output on the next request', async () => {
  const sent: string[] = []
  const argv = [process.execPath, '--version']
  await using term = await start(
    process.cwd(),
    {
      async complete({ messages }) {
        sent.push(messages.at(-1)!.content)
        return { content: 'done-' + sent.length, calls: [] }
      },
    },
    [argv],
  )
  term.input.write('!!' + JSON.stringify(argv) + '\r')
  await term.wait('F8 同意')
  assert.equal(sent.length, 0)
  term.input.write('\x1b[19~')
  await term.wait(process.version)
  term.input.write('first\r')
  await term.wait('done-1')
  assert.equal(sent[0], 'first')
  const mark = term.raw().length
  term.input.write('!' + JSON.stringify(argv) + '\r')
  await until(() => term.raw().slice(mark).includes('F8 同意'))
  term.input.write('\x1b[19~')
  await term.wait('下次提问将附带')
  term.input.write('second\r')
  await term.wait('done-2')
  assert.ok(sent[1]!.includes(process.version))
})

test('branch navigation restores a previous question without sending; manual summary survives session changes', async () => {
  const sent: string[] = []
  await using term = await start(process.cwd(), {
    async complete({ messages, tools }) {
      const last = messages.at(-1)!.content
      sent.push(last)
      return { content: tools.length ? 'result-' + sent.length : 'kept milestone', calls: [] }
    },
  })
  term.input.write('initial draft\r')
  await term.wait('result-1')
  term.input.write('second idea\r')
  await term.wait('result-2')
  term.input.write('/compact milestone\r')
  await term.wait('kept milestone')
  term.input.write('/tree\r')
  await term.wait('会话树')
  term.input.write('\r')
  await term.wait('选择续写位置')
  term.input.write('修改问题 second\r')
  await term.wait('已创建分支')
  const name = term.app.dialog.name
  assert.notEqual(name, 'test')
  assert.equal(term.app.sessions.revision(name), 1)
  assert.equal(sent.length, 3)
  term.input.write(' changed\r')
  await term.wait('result-4')
  assert.match(sent[3]!, /second idea changed/)
  assert.doesNotMatch(sent[3]!, /kept milestone/)
  term.input.write('/resume\r')
  await term.wait('切换会话')
  term.input.write('test\r')
  await until(() => term.app.dialog.name === 'test')
  term.input.write('now\r')
  await term.wait('result-5')
  assert.match(sent[4]!, /kept milestone/)
})

test('image attachments are explicit, transient, session-bound and cannot follow links', async () => {
  await using folder = await mkdtempDisposable(join(tmpdir(), 'aicode-picture-'))
  const png =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZsAAAAASUVORK5CYII='
  await writeFile(join(folder.path, 'my picture.png'), Buffer.from(png, 'base64'))
  const sent: string[] = []
  await using term = await start(folder.path, {
    async complete({ messages }) {
      sent.push(JSON.stringify(messages))
      return { content: 'received-' + sent.length, calls: [] }
    },
  })
  term.input.write('/attach ../my picture.png\r')
  await term.wait('Protected')
  term.input.write('/attach my picture.png\r')
  await term.wait('已附加')
  assert.equal(sent.length, 0)
  term.input.write('check it\r')
  await term.wait('received-1')
  assert.ok(sent[0]!.includes(png))
  assert.ok(!term.raw().includes(png))
  term.input.write('more\r')
  await term.wait('received-2')
  assert.ok(!sent[1]!.includes(png))
  assert.ok(!JSON.stringify(term.app.sessions.export('test')).includes(png))
})

test('external editor replaces a draft without sending, and plugin overlays own input until closed', async () => {
  const calls: string[] = []
  await using term = await start(
    process.cwd(),
    {
      async complete() {
        throw Error('unexpected model call')
      },
    },
    undefined,
    {
      async editExternally(text) {
        calls.push(text)
        return text + '\nreviewed draft'
      },
    },
  )
  term.input.write('draft\x07')
  await term.wait('reviewed draft')
  assert.deepEqual(calls, ['draft'])
  const plugin = term.app.use({
    name: 'test-overlay',
    inject: ['ui', 'dialog'],
    apply(ctx) {
      ctx.effect(() => ctx.ui.registerShortcut('alt+b', '/review'))
      ctx.effect(() =>
        ctx.dialog.add('review', 'render', async () => {
          const selection = await ctx.ui.custom({
            title: 'review mode',
            render: () => ['press 2'],
            key: (k) => (k.name === '2' ? 'two' : undefined),
          })
          return selection ? 'choice ' + selection : 'cancelled'
        }),
      )
    },
  })
  await plugin
  term.input.write('\x1bb')
  await term.wait('press 2')
  term.input.write('2')
  await term.wait('choice two')
  await plugin.dispose()
  assert.equal(term.app.sessions.history('test').length, 0)
})

test('Pi mode offers slash suggestions automatically and only submits a chosen command on a separate Enter', async () => {
  await using term = await start(
    process.cwd(),
    {
      async complete() {
        throw Error('unexpected request')
      },
    },
    undefined,
    { preferences: { profile: 'pi' } },
  )
  term.input.write('/se')
  await term.wait('命令建议')
  term.input.write('\x1b[B\r')
  await term.wait('已填入命令')
  assert.equal(term.contains('未知命令'), false)
  term.input.write('\x15/settings\r')
  await term.wait('终端设置')
})

test('session reports current costs separately and masks split secrets after control removal', async (t) => {
  const old = process.env.AICODE_API_KEY
  t.after(() => {
    if (old === undefined) delete process.env.AICODE_API_KEY
    else process.env.AICODE_API_KEY = old
  })
  const key = 'fixture-mask-key'
  process.env.AICODE_API_KEY = key
  await using term = await start(process.cwd(), {
    async complete({ onText }) {
      onText('fixture-mask-\u0007')
      onText('key')
      return {
        content: 'fixture-mask-\u0007key',
        calls: [],
        usage: { input: 101, output: 52, cached: 18 },
      }
    },
  })
  term.input.write('sample\r')
  await until(() => term.app.sessions.revision('test') === 1)
  term.input.write('/copy\r')
  await term.wait('已请求复制')
  assert.ok(term.raw().includes(Buffer.from('[redacted]').toString('base64')))
  assert.ok(!term.contains(key))
  const afterCopy = term.raw().length
  term.input.write('/session\r')
  await until(() => term.raw().slice(afterCopy).includes('101 输入'))
})

test('retry restores applied directions and leaves follow-ups paused for explicit recovery', async () => {
  const gate = Promise.withResolvers<void>()
  const prompts: string[] = []
  await using term = await start(process.cwd(), {
    async complete({ messages }) {
      prompts.push(messages.at(-1)!.content)
      if (prompts.length === 1) await gate.promise
      if (prompts.length === 2) throw Error('synthetic failure')
      return { content: 'complete-' + prompts.length, calls: [] }
    },
  })
  term.input.write('initial\r')
  await until(() => prompts.length === 1)
  term.input.write('amendment\rnext task\x11')
  gate.resolve()
  await term.wait('synthetic failure')
  term.input.write('/retry\r')
  await term.wait('已恢复上次任务')
  term.input.write('\r')
  await term.wait('complete-3')
  assert.equal(prompts[2], 'initial\n\namendment')
  term.input.write('\x1bq')
  await term.wait('已取回待发消息')
  assert.equal(prompts.length, 3)
  term.input.write('\r')
  await term.wait('complete-4')
  assert.match(prompts[3]!, /next task$/)
})

test('history from a different client cannot become a terminal operation when recalled or forked', async () => {
  const prompts: string[] = []
  await using term = await start(process.cwd(), {
    async complete({ messages }) {
      prompts.push(messages.at(-1)!.content)
      return { content: 'safe-turn-' + prompts.length, calls: [] }
    },
  })
  term.app.sessions.import('test', [
    { prompt: '/new shadow', answer: 'external' },
    { prompt: '!!do not execute', answer: 'external' },
  ])
  term.input.write('\x12shadow\r')
  await term.wait('已填入历史输入')
  term.input.write('\r')
  await wait(100)
  assert.equal(term.app.dialog.name, 'test')
  assert.match(prompts[0]!, /\/new shadow$/)
  term.input.write('/fork\r')
  await term.wait('选择分支起点')
  term.input.write('execute\r')
  await term.wait('已创建分支')
  term.input.write('\r')
  await term.wait('safe-turn-2')
  assert.match(prompts[1]!, /!!do not execute$/)
})

test('the documented settings file and UI extension load together and clean up their bindings', async () => {
  const text = (await readFile(new URL('../docs/terminal.md', import.meta.url), 'utf8')).replaceAll(
    '\r',
    '',
  )
  const body = (lang: string) =>
    text.split('\x60\x60\x60' + lang + '\n')[1]!.split('\x60\x60\x60')[0]!
  const preferences = JSON.parse(body('json'))
  const extension = await import(
    'data:text/javascript;base64,' + Buffer.from(body('js')).toString('base64')
  )
  await using term = await start(
    process.cwd(),
    {
      async complete() {
        throw Error('unexpected model request')
      },
    },
    undefined,
    { preferences },
  )
  const installed = term.app.use(extension.default)
  await installed
  await term.wait('项目已加载')
  term.input.write('\x1bb')
  await term.wait('查看项目状态')
  term.input.write('\r')
  await wait(60)
  await installed.dispose()
  assert.ok(!term.app.dialog.commands().includes('/project-status'))
  term.input.write('\x1b' + preferences.bindings.commands.split('+')[1])
  await term.wait('选择命令')
})

test('the CLI profile registers all Pi 1.10 reference commands and sharing uses a real approval gate', async () => {
  const { switchableModelFromEnv } = await import('../src/plugins/model/index.ts')
  const { terminalResources } = await import('../src/cli/resources.ts')
  await using dir = await mkdtempDisposable(join(tmpdir(), 'aicode-reference-'))
  const resources = await terminalResources(dir.path, join(dir.path, '.account'))
  const { models } = switchableModelFromEnv({
    AICODE_PROVIDER: 'custom',
    AICODE_BASE_URL: 'http://127.0.0.1:1/v1',
    AICODE_MODEL: 'example',
  })
  await using term = await start(
    dir.path,
    {
      async complete() {
        throw Error('unexpected model call')
      },
    },
    undefined,
    { models, resources, preferences: resources.initial.preferences },
  )
  const reference =
    'settings model thinking scoped-models login logout llama new resume name session tree fork clone compact import copy export share bug trust mcp reload hotkeys changelog quit'.split(
      ' ',
    )
  const { dialog, sessions } = term.app
  for (const name of reference) {
    assert.ok(dialog.commands().includes('/' + name), name)
    assert.ok(dialog.describe(name))
  }
  sessions.import(dialog.name, [{ prompt: 'public example', answer: 'fixed' }])
  term.input.write('/share local\r')
  await term.wait('本机只读分享')
  term.input.write('\r')
  await term.wait('已取消分享')
  assert.ok(!term.contains('http://127.0.0.1:'))
  term.input.write('/bug example\r')
  await term.wait('保存本地问题报告')
  term.input.write('\x1b[19~')
  await term.wait('已保存本地问题报告')
  const { readdir } = await import('node:fs/promises')
  const [report] = await readdir(join(dir.path, '.account'))
  assert.match(report!, /^bug-.*\.txt$/)
  const text = await readFile(join(dir.path, '.account', report!), 'utf8')
  assert.match(text, /example/)
  assert.doesNotMatch(text, /public example|fixed/)
})

test('TUI shows an in-flight plan and recovery restores an editable draft without dispatch', async () => {
  const requests: string[] = []
  await using term = await start(
    process.cwd(),
    {
      async complete({ messages, signal }) {
        requests.push(messages[1]!.content)
        if (requests.length === 1)
          return {
            content: '',
            calls: [
              {
                name: 'plan',
                id: 'plan',
                arguments: JSON.stringify({ steps: ['读源码', '跑检查'], done: 1 }),
              },
            ],
          }
        if (requests.length === 2)
          await new Promise((_, reject) =>
            signal.addEventListener('abort', () => reject(signal.reason)),
          )
        if (requests.length === 3) throw Error('second interruption')
        return { content: '已复查', calls: [] }
      },
    },
    undefined,
    {},
    true,
  )
  term.input.write('处理接口迁移\r')
  await term.wait('计划 1/2')
  await until(() => requests.length === 2)
  term.input.write('/plan\r')
  await term.wait('✓ 读源码')
  term.input.write('\x03')
  await term.wait('已停止当前任务')
  term.input.write('/resume-task\r')
  await term.wait('已恢复任务草稿')
  assert.equal(requests.length, 2)
  term.input.write('，先做检查\r')
  await term.wait('second interruption')
  term.input.write('/retry\r')
  await term.wait('已恢复上次任务')
  term.input.write('\r')
  await term.wait('已复查')
  assert.match(requests[2]!, /处理接口迁移，先做检查/)
  assert.match(requests[3]!, /处理接口迁移，先做检查/)
  assert.equal(term.app.tasks.draft('test'), undefined)
})

test('TUI reports a failed model assertion, then its recheck after an approved edit', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'aicode-tui-'))
  await writeFile(join(dir.path, 'color.ts'), 'export type Color = "red"')
  const source =
    "import type {Color} from './color'\ntype Verify=AICodeExpect<AICodeEqual<Color,'blue'>>"
  let step = 0
  await using term = await start(
    dir.path,
    {
      async complete() {
        const tool = (name: string, args: object) => ({
          content: '',
          calls: [{ name, id: 'x', arguments: JSON.stringify(args) }],
        })
        switch (++step) {
          case 1:
            return tool('code', { op: 'probe', source })
          case 2:
            return tool('edit', { path: 'color.ts', old: 'red', new: 'blue' })
          default:
            return { content: 'review complete', calls: [] }
        }
      },
    },
    undefined,
    { checkCode: true },
  )
  term.input.write('check colors\r')
  await term.wait('+export type Color')
  assert.match(
    stripVTControlCharacters(term.raw()).split('确认 · ').at(-1)!,
    /最近检查.*模型示例检查未通过/,
  )
  term.input.write('\x1b[19~')
  await term.wait('模型示例复查通过')
  await term.wait('review complete')
  assert.ok(term.contains('TS/JS 局部检查通过'))
  assert.equal(step, 3)
})

test('TUI separates a passing probe from feedback about its coverage', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'aicode-tui-probe-'))
  await writeFile(join(dir.path, 'model.ts'), 'export type Test<T> = T')
  let step = 0
  await using term = await start(
    dir.path,
    {
      async complete() {
        const next = [
          ['edit', { path: 'model.ts', old: '= T', new: '= T extends number ? 1 : 2' }],
          [
            'code',
            {
              op: 'probe',
              source: "import type { Test } from './model'\nconst x:Test<number> = 1",
            },
          ],
          [
            'code',
            { op: 'probe', source: "import type { Test } from './model'\nconst x:Test<3> = 2" },
          ],
        ] as const
        const action = next[step++]
        if (!action) return { content: 'report only', calls: [] }
        return {
          content: '',
          calls: [{ id: String(step), name: action[0], arguments: JSON.stringify(action[1]) }],
        }
      },
    },
    undefined,
    { checkCode: true },
  )
  term.input.write('compare types\r')
  await term.wait('确认 · edit')
  term.input.write('\x1b[19~')
  await term.wait('两种实现都通过了当前示例')
  await term.wait('候选改法在内存中通过了失败的示例')
  await term.wait('report only')
  assert.equal(step, 4)
  assert.equal(
    await readFile(join(dir.path, 'model.ts'), 'utf8'),
    'export type Test<T> = T extends number ? 1 : 2',
  )
})

test('TUI separates inferred aliases from assertions and marks the steps needing verification', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'aicode-plan-ui-'))
  await using term = await start(
    dir.path,
    {
      async complete() {
        throw Error('unexpected model call')
      },
    },
    undefined,
    { checkCode: true },
    true,
  )
  term.app.emit('task/plan', { steps: ['修改', '复核'], done: 1, verify: [2] }, 'test')
  term.input.write('/plan\r')
  await term.wait('✓ 修改')
  assert.ok(term.contains('复核 · 待验收'))
  term.app.emit('task/plan', { steps: ['修改', '复核'], done: 2, verify: [2] }, 'test')
  term.input.write('/plan\r')
  await term.wait('复核 · 已验收')
  term.app.emit(
    'code/probe',
    { passed: true, recheck: false, observation: true },
    new AbortController().signal,
  )
  await term.wait('仅推导类型，未验证断言')
  term.app.emit(
    'code/probe',
    { passed: true, recheck: false, cached: true },
    new AbortController().signal,
  )
  await term.wait('已复用上次通过的类型断言')
  assert.ok(!term.contains('模型示例检查通过'))
})

test('test-first TUI shows which named type case failed and the post-approval totals', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'aicode-cases-ui-'))
  await writeFile(join(dir.path, 'state.ts'), 'export type State = false')
  let step = 0
  await using term = await start(
    dir.path,
    {
      async complete() {
        const tool = (name: string, args: object) => ({
          content: '',
          calls: [{ id: 's', name, arguments: JSON.stringify(args) }],
        })
        if (++step === 1)
          return tool('type_cases', {
            setup: "import type {State} from './state'",
            cases: [{ name: '初始可用', actual: 'State', expected: 'true' }],
          })
        if (step === 2) return tool('edit', { path: 'state.ts', old: 'false', new: 'true' })
        return { content: 'checked', calls: [] }
      },
    },
    undefined,
    { testFirst: true },
  )
  term.input.write('test first\r')
  await term.wait('+export type State')
  assert.match(
    stripVTControlCharacters(term.raw()).split('确认 · ').at(-1)!,
    /最近检查.*类型用例初检 0\/1 · 初始可用/,
  )
  term.input.write('\x1b[19~')
  await term.wait('类型用例复查 1/1')
  await term.wait('checked')
  assert.equal(step, 3)
})
