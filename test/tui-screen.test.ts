import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { stripVTControlCharacters as strip } from 'node:util'
import width from 'string-width'
import { Screen, type MenuView, type Theme } from '../src/plugins/tui/screen.ts'

type View = Parameters<Screen['draw']>[0]
function terminal(theme: Theme = 'mono', columns = 54, rows = 16) {
  const out = Object.assign(new PassThrough(), { columns, rows })
  const screen = new Screen(out, theme)
  let raw = ''
  out.setEncoding('utf8').on('data', (chunk) => {
    raw += chunk
  })
  function draw(view: Partial<View> = {}, force = true) {
    raw = ''
    screen.draw(
      {
        title: 'test · 只读',
        status: '就绪',
        hint: 'default hint',
        editor: { text: 'draft', cursor: 5 },
        blocks: [],
        expanded: false,
        ...view,
      },
      force,
    )
    const lines = raw.split('\x1b[2K').slice(1).map(strip)
    for (const line of lines)
      assert(width(line) < out.columns, 'line overflow: ' + JSON.stringify(line))
    for (const [, row, col] of raw.matchAll(/\[(\d+);(\d+)H/g)) {
      assert(Number(row) > 0 && Number(row) <= out.rows)
      assert(Number(col) > 0 && Number(col) <= out.columns)
    }
    return { raw, lines, text: lines.join('\n') }
  }
  return { screen, out, draw }
}

test('menu follows the selection and keeps the editor, query, item count and contextual keys visible', () => {
  const { draw } = terminal('mono', 40, 11)
  const menu: MenuView = {
    title: '选择文件',
    items: Array.from({ length: 80 }, (_, i) => 'src/entry-' + i + '.ts'),
    selected: 0,
    query: 'entry',
    hint: 'Enter 确认 · Esc 返回',
  }
  const first = draw({ menu })
  assert.match(first.text, /选择文件 +1\/80/)
  assert.match(first.text, /› src\/entry-0\.ts/)
  assert.match(first.text, /⌕ entry/)
  assert(first.raw.includes('\x1b[4;9H\x1b[?25h'))
  assert.match(first.text, /draft/)
  assert.match(first.text, /Enter 确认/)
  assert.doesNotMatch(first.text, /default hint/)
  menu.selected = 79
  const end = draw({ menu })
  assert.match(end.text, /80\/80/)
  assert.match(end.text, /› src\/entry-79\.ts/)
  assert.doesNotMatch(end.text, /entry-0\.ts/)
  const empty = draw({ menu: { ...menu, items: [], query: '中'.repeat(80) + '最后' } })
  assert.match(empty.text, /0\/0/)
  assert.match(empty.text, /没有匹配项/)
  assert.match(empty.text, /最后/)
})

test('review has priority over menus, preserves literal syntax and uses independent paging', () => {
  const { draw, screen } = terminal('dark', 48, 10)
  const blocks = Array.from({ length: 45 }, (_, i) => ({ tone: 'text' as const, text: 'row-' + i }))
  screen.scroll = 12
  const before = draw({ blocks })
  const menu = { title: 'choose', items: ['selection'], selected: 0 }
  const review = {
    title: 'edit src/file.ts',
    body: [
      '@@ -1 +1',
      '-old',
      '+**literal**',
      ...Array.from({ length: 20 }, (_, i) => 'line ' + i),
    ].join('\n'),
  }
  const top = draw({ blocks, menu, review })
  assert.match(top.text, /确认 · edit/)
  assert.match(top.text, /1–7 \/ 23/)
  assert.match(top.text, /\+\*\*literal\*\*/)
  assert.match(top.text, /F8 同意.*N\/Esc 拒绝/)
  assert.doesNotMatch(top.text, /selection|draft|default hint|row-/)
  assert(!top.raw.includes('\x1b[?25h'))
  screen.scroll += 100
  assert.match(draw({ review }).text, /line 19/)
  assert.match(draw({ menu }).text, /selection/)
  assert.equal(screen.scroll, 12)
  assert.equal(draw({ blocks }).text, before.text)
})

test('incremental Markdown keeps open fences, inline styles and list indentation across stream boundaries', () => {
  const { draw, screen } = terminal('dark', 42, 21)
  const parts = [
    '## 摘要\n- **半',
    '段** 和 `foo()`\n2. step\n```',
    'ts\nconst x = "value"',
    ' // note\n```\n```diff\n@@ -1\n-old\n+new',
    '\n```\n**完成**',
  ]
  let text = ''
  for (const delta of parts) {
    text += delta
    const view = { blocks: [{ tone: 'text' as const, text }] }
    const fresh = terminal('dark', 42, 21).draw(view)
    assert.equal(draw(view).raw, fresh.raw)
  }
  const view = { blocks: [{ tone: 'text' as const, text }] }
  const result = draw(view)
  assert.match(result.text, /▎ 摘要/)
  assert.match(result.text, /• 半段 和 foo\(\)/)
  assert.match(result.text, /2\. step/)
  assert.match(result.text, /│ const x = "value" \/\/ note/)
  assert(result.raw.includes('\x1b[1m完成'))
  assert(result.raw.includes('\x1b[38;5;210m-old'))
  assert(result.raw.includes('\x1b[38;5;78m+new'))
  assert.equal(draw(view, false).raw, '')
  screen.theme = 'light'
  const light = draw(view)
  assert.equal(light.text, result.text)
  assert.notEqual(light.raw, result.raw)
  screen.theme = 'mono'
  const mono = draw(view)
  assert.equal(mono.text, result.text)
  assert.doesNotMatch(mono.raw, /\[[\d;]*m/)
})

test('wide graphemes and untrusted terminal text stay inside narrow views and approval never appears when hidden', () => {
  const injection = '\x1b]52;c;bad\x07\u202e'
  const message = '中文👩‍💻e\u0301'.repeat(24) + injection
  const view: Partial<View> = {
    blocks: [{ tone: 'text', text: '- **' + message + '**' }],
    editor: { text: message, cursor: message.length },
    status: message,
    title: message,
    hint: message,
  }
  for (const columns of [1, 2, 10, 14, 15, 20, 29, 30, 31, 48, 89]) {
    const { draw } = terminal('light', columns, 9)
    const frames = [
      draw(view),
      draw({ ...view, menu: { title: message, items: [message], query: message, selected: 0 } }),
      draw({ ...view, review: { title: message, body: message } }),
    ]
    for (const frame of frames)
      for (const unsafe of ['\x1b]52', '\u202e', '\x07', '\ufffd'])
        assert(!frame.raw.includes(unsafe))
    if (columns < 30) assert.doesNotMatch(frames[2]!.text, /F8 同意/)
  }
})

test('status meter and foldable tool details only redraw changed terminal rows', () => {
  const { draw } = terminal('dark', 92, 15)
  const status = '排队 1 · 运行中 3s · 第 1 步 · 上下文 ~16000/32000 · Ctrl+C 取消'
  const view = {
    status,
    blocks: [{ tone: 'success' as const, text: '✓ read', detail: 'literal **detail**' }],
  }
  const first = draw(view)
  assert.match(first.text, /━━━━━─────/)
  assert.doesNotMatch(first.text, /detail/)
  const next = draw({ ...view, expanded: true }, false)
  assert.match(next.text, /literal \*\*detail\*\*/)
  assert.equal(next.lines.length, 1)
  assert.doesNotMatch(next.text, /aicode|draft|hint/)
})

test('reloading a palette refreshes cached blocks, streamed lines and review colors', () => {
  const { screen, draw } = terminal('dark')
  const blocks: View['blocks'] = [
    { tone: 'accent', text: 'label' },
    { tone: 'text', text: '# Heading\nbody' },
  ]
  const review = { title: 'Review', body: '+NEW' }
  draw({ blocks })
  screen.palette = { accent: 93 }
  const patch = draw({ blocks }, false).raw
  assert(patch.includes('38;5;93mlabel'))
  assert(patch.includes('Heading'))
  draw({ review })
  screen.palette = { success: 42 }
  assert(draw({ review }, false).raw.includes('38;5;42m+NEW'))
})

test('reading uses the input rows for paging and approval takes precedence', () => {
  const { draw } = terminal('mono', 30, 10)
  const view = {
    reading: true,
    hint: 'Esc 返回',
    blocks: Array.from({ length: 12 }, (_, i) => ({ text: 'entry ' + i, tone: 'muted' as const })),
  }
  const page = draw(view)
  assert.equal(page.lines.filter((line) => line.includes('entry')).length, 7)
  assert.match(page.text, /Esc 返回/)
  assert.doesNotMatch(page.text, /draft/)
  assert(!page.raw.includes('\x1b[?25h'))
  const review = { title: 'command', body: 'literal' }
  const guarded = draw({ ...view, review })
  assert.match(guarded.text, /F8 同意.*N\/Esc 拒绝/)
  assert.doesNotMatch(guarded.text, /entry|Esc 返回/)
})
