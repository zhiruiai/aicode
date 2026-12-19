import { type Writable } from 'node:stream'
import width from 'string-width'
import { printable } from '../redaction.ts'
import type { Editor } from './editor.ts'
import type { Pointer } from './input.ts'
import { graphics, preview, type Preview } from './preview.ts'
import { diffTone, type Line, markdown, type MarkdownState, type Tone } from './markdown.ts'

export interface Block {
  tone: Tone
  text: string
  detail?: string
}
export type Theme = 'dark' | 'light' | 'mono'
export type Display = Writable & { columns: number; rows: number; isTTY?: boolean }
const palettes = {
  dark: { muted: 245, accent: 81, success: 78, warn: 222, error: 210, code: 183, selection: 24 },
  light: { muted: 242, accent: 25, success: 28, warn: 130, error: 160, code: 90, selection: 153 },
}
const segmenter = new Intl.Segmenter()
const reset = '\x1b[0m'

function wrap(raw: string, limit: number, cursor?: number) {
  const rows: string[] = []
  // Slice original strings so cached rows don't retain a chain of per-character strings.
  if (/^[ -~]*$/.test(raw)) {
    for (let i = 0; i < raw.length || i === 0; i += limit) rows.push(raw.slice(i, i + limit))
    const row = Math.min(rows.length - 1, Math.floor((cursor ?? 0) / limit))
    return { rows, x: (cursor ?? 0) - row * limit, row }
  }
  let start = 0,
    col = 0,
    row = 0,
    x = 0
  const push = (end: number, next = end) => {
    rows.push(raw.slice(start, end))
    start = next
    col = 0
  }
  for (const { segment, index } of segmenter.segment(raw)) {
    const size = segment === '\n' ? 0 : width(segment)
    if (col + size > limit) push(index)
    if (index === cursor) {
      x = col
      row = rows.length
    }
    if (segment === '\n') push(index, index + 1)
    else col += size
  }
  if (cursor === raw.length) {
    x = col
    row = rows.length
  }
  push(raw.length)
  return { rows, x, row }
}

function safe(value: string) {
  return printable(value).replaceAll('\t', '  ').toWellFormed()
}
function single(value: string) {
  return safe(value).replaceAll('\n', ' ')
}

// Truncate at display cells, preserving emoji clusters and wide characters.
function fit(text: string, limit: number, tail = false) {
  if (limit < 1) return ''
  if (tail && width(text) > limit) {
    const parts = segmenter.segment(text)
    let start = text.length,
      room = limit - 1
    while (start) {
      const { segment, index } = parts.containing(start - 1)!
      room -= width(segment)
      if (room < 0) break
      start = index
    }
    return '…' + text.slice(start)
  }
  if (/^[ -~]*$/.test(text)) return text.length <= limit ? text : text.slice(0, limit - 1) + '…'
  let used = 0
  let cut = 0
  for (const { segment, index } of segmenter.segment(text)) {
    used += width(segment)
    if (used > limit) return text.slice(0, cut) + '…'
    if (used < limit) cut = index + segment.length
  }
  return text
}

export interface MenuView {
  title: string
  inline?: boolean
  focus?: (index: number) => void
  items: readonly string[]
  /** Zero-based index in the current filtered list. */
  selected: number
  query?: string
  hint?: string
}

interface View {
  images?: Preview['images']
  title: string
  status: string
  hint: string
  editor: Pick<Editor, 'text' | 'cursor'>
  blocks: readonly Block[]
  expanded: boolean
  menu?: MenuView
  reading?: boolean
  widgets?: readonly string[]
  review?: { title: string; body: string }
}

export class Screen {
  theme: Theme
  inlineImages = true
  private readonly graphics: ReturnType<typeof graphics>
  private preview?: Preview
  private tracking = false
  private opened = false
  private menuTarget?: {
    view: MenuView
    items: readonly string[]
    y: number
    first: number
    end: number
  }
  private colors: Partial<typeof palettes.dark> = {}
  get palette() {
    return this.colors
  }
  set palette(colors: Partial<typeof palettes.dark>) {
    this.colors = colors
    this.cache = new WeakMap()
    this.stream = undefined
    if (this.review) this.review.key = ''
  }
  private position = 0
  private review?: { title: string; body: string; key: string; lines: string[]; scroll: number }
  private previous: string[] = []
  private cursor = ''
  private stream?: {
    key: string
    prefix: string
    state: MarkdownState
    count: number
    lines: string[]
  }
  private cache = new WeakMap<
    Block,
    { key: string; source: string; detail?: string; lines: string[] }
  >()
  private out: Display

  constructor(output: Display, theme: Theme, env = process.env) {
    this.out = output
    this.theme = theme
    this.graphics = output.isTTY ? graphics(env) : undefined
  }
  get mouse() {
    return this.tracking
  }
  set mouse(value: boolean) {
    if (value === this.tracking) return
    this.tracking = value
    if (this.opened) this.track(value)
  }
  private track(enabled: boolean) {
    this.out.write(enabled ? '\x1b[?1006h\x1b[?1000h' : '\x1b[?1000l\x1b[?1006l')
  }
  point({ x, y, wheel }: Pointer) {
    if (!this.tracking || !this.opened || !this.usable(!!this.review)) return
    if (x < 1 || x > this.out.columns || y < 1 || y > this.out.rows) return
    if (this.menuTarget) {
      const { view, items, y: top, first, end } = this.menuTarget
      if (!items.length || view.items !== items) return
      const index = wheel
        ? Math.max(0, Math.min(items.length - 1, view.selected + wheel))
        : first + y - top
      if (!wheel && (index < first || index >= end || x === 1 || x === this.out.columns)) return
      // A pointer may move focus. Only a separate keystroke confirms the choice.
      view.selected = index
      view.focus?.(index)
    } else if (wheel) this.scroll += (this.review ? 3 : -3) * wheel
  }
  get scroll() {
    return this.review?.scroll ?? this.position
  }
  set scroll(value: number) {
    const offset = Math.max(0, Math.trunc(value) || 0)
    if (this.review) this.review.scroll = offset
    else this.position = offset
  }
  usable(review = false) {
    return (
      (this.out.rows ?? 24) >= (review ? 7 : 6) && (this.out.columns ?? 80) >= (review ? 30 : 14)
    )
  }
  open() {
    this.previous = []
    this.out.write('\x1b[?1049h\x1b[?2004h\x1b[2J')
    this.opened = true
    if (this.tracking) this.track(true)
  }
  close() {
    this.opened = false
    if (this.tracking) this.track(false)
    if (this.preview) this.out.write(this.preview.clear + '\x1b[2J')
    this.preview = undefined
    this.out.write((this.theme === 'mono' ? '' : reset) + '\x1b[?25h\x1b[?2004l\x1b[?1049l')
  }
  private color(text: string, tone: Tone, bold = false) {
    if (!text || this.theme === 'mono' || (tone === 'text' && !bold)) return text
    const fg =
      tone === 'text'
        ? '1'
        : (bold ? '1;' : '') + '38;5;' + (this.palette[tone] ?? palettes[this.theme][tone])
    return '\x1b[' + fg + 'm' + text + reset
  }

  // Split spans across physical lines only after measuring the unstyled graphemes.
  private paint(line: Line, n: number, target: string[]) {
    // All Markdown prefixes are single-cell markers, spaces and digits.
    const prefix = (line.prefix ?? '').slice(0, n - 2)
    const indent = prefix.length
    const text = line.spans.map((span) => span[0]).join('')
    let index = 0,
      offset = 0,
      first = true
    for (const row of wrap(text, n - indent).rows) {
      let value =
        first || line.repeat
          ? this.color(prefix, line.repeat ? 'muted' : 'accent')
          : ' '.repeat(indent)
      first = false
      let left = row.length
      while (left) {
        const [part, tone, bold] = line.spans[index]!
        const length = Math.min(left, part.length - offset)
        value += this.color(part.slice(offset, offset + length), tone, bold)
        offset += length
        left -= length
        if (offset === part.length) {
          index++
          offset = 0
        }
      }
      target.push(value)
    }
  }
  private block(b: Block, n: number, expanded: boolean, latest: boolean) {
    const key = n + this.theme
    const detail = expanded ? b.detail : undefined
    const prior = this.cache.get(b)
    if (prior?.key === key && prior.source === b.text && prior.detail === detail) return prior.lines
    let lines: string[] = []
    const body = safe(b.text)
    if (b.tone === 'text') {
      // A delta replaces the latest block. Reuse the completed lines and
      // fence state, reparsing the open line as inline delimiters arrive.
      const prior =
        latest && this.stream?.key === key && body.startsWith(this.stream.prefix)
          ? this.stream
          : undefined
      const state = prior ? { ...prior.state } : { fence: '', diff: false }
      const start = prior?.prefix.length ?? 0
      const tail = latest ? body.lastIndexOf('\n') + 1 : 0
      if (prior) lines = prior.lines.slice(0, prior.count)
      if (tail > start)
        for (const line of markdown(body.slice(start, tail - 1), state)) this.paint(line, n, lines)
      if (latest)
        this.stream = {
          key,
          prefix: body.slice(0, tail),
          state: { ...state },
          count: lines.length,
          lines,
        }
      for (const line of markdown(body.slice(tail), state)) this.paint(line, n, lines)
    } else {
      for (const raw of body.split('\n'))
        for (const row of wrap(raw, n).rows) lines.push(this.color(row, b.tone))
    }
    if (detail) {
      for (const raw of safe(detail).split('\n')) {
        const tone = diffTone(raw)
        this.paint(
          { prefix: '│ ', repeat: true, spans: [[raw, tone === 'text' ? 'muted' : tone]] },
          n,
          lines,
        )
      }
    }
    this.cache.set(b, { key, source: b.text, detail, lines })
    return lines
  }

  private transcript(view: View, n: number, capacity: number) {
    const groups: string[][] = []
    let total = 0
    for (let i = view.blocks.length - 1; i >= 0 && total < capacity + this.position; i--) {
      const group = this.block(view.blocks[i]!, n, view.expanded, i === view.blocks.length - 1)
      total += group.length
      groups.push(group)
    }
    this.position = Math.min(this.position, Math.max(0, total - capacity))
    // Only the oldest collected block can extend above the viewport.
    let start = Math.max(0, total - this.position - capacity)
    const body: string[] = []
    for (const group of groups.reverse()) {
      for (let i = start; i < group.length; i++) {
        if (body.length === capacity) return body
        body.push(group[i]!)
      }
      start = 0
    }
    return body
  }

  private approval(review: NonNullable<View['review']>, n: number, capacity: number) {
    const key = n + this.theme
    const same = this.review?.body === review.body && this.review.title === review.title
    if (!same || this.review?.key !== key) {
      const lines: string[] = []
      for (const raw of safe(review.body).split('\n')) {
        const tone = diffTone(raw)
        for (const row of wrap(raw, n).rows) lines.push(this.color(row, tone))
      }
      this.review = {
        title: review.title,
        body: review.body,
        key,
        lines,
        scroll: same ? this.scroll : 0,
      }
    }
    const { lines, scroll } = this.review
    const first = Math.min(scroll, Math.max(0, lines.length - capacity))
    this.review.scroll = first
    const last = Math.min(lines.length, first + capacity)
    const range = first + 1 + '–' + last + ' / ' + lines.length
    return { body: lines.slice(first, last), range }
  }

  private menu(menu: MenuView, n: number, capacity: number) {
    const count = menu.items.length
    const selected = count ? Math.max(0, Math.min(count - 1, Math.trunc(menu.selected) || 0)) : -1
    const ratio = selected + 1 + '/' + count
    const query = menu.query === undefined ? '' : '⌕ ' + fit(single(menu.query), n - 2, true)
    const separate = !!query && capacity >= 3
    const title = single(menu.title)
    const space = Math.max(0, n - ratio.length - 1)
    const label = fit(!separate && query ? query + '  ' + title : title, space)
    const heading =
      this.color(label, 'accent', true) +
      ' '.repeat(Math.max(0, n - ratio.length - width(label))) +
      this.color(fit(ratio, n), 'muted')
    const body: string[] = []
    if (capacity > 1) body.push(heading)
    if (separate) body.push(this.color(query, 'muted'))
    const slots = capacity - body.length
    const start = Math.max(0, Math.min(count - slots, selected - Math.floor(slots / 2)))
    const end = Math.min(count, start + slots)
    const target = { view: menu, items: menu.items, y: 3 + body.length, first: start, end }
    for (let i = start; i < end; i++) {
      const text = fit(single(menu.items[i]!), n - 2)
      if (i !== selected) body.push('  ' + text)
      else if (this.theme === 'mono') body.push('› ' + text)
      else {
        const bg = this.palette.selection ?? palettes[this.theme].selection
        const fg = this.theme === 'dark' ? 231 : 17
        const padded = text + ' '.repeat(Math.max(0, n - 2 - width(text)))
        body.push(`\x1b[1;38;5;${fg};48;5;${bg}m› ${padded}${reset}`)
      }
    }
    if (!count) body.push(this.color(fit('  没有匹配项', n), 'muted'))
    return { body, heading, target, queryColumn: separate ? 2 + width(query) : undefined }
  }

  private status(value: string, n: number, showPosition: boolean) {
    const label = single(value)
    const tone = label.includes('运行中')
      ? 'accent'
      : /取消|未完成|失败/.test(label)
        ? 'warn'
        : 'success'
    const note = showPosition && this.position ? '↕ ' + this.position + '  ' : ''
    const meter = /上下文\s*~?(\d+)\/(\d+)/.exec(label)
    let right = ''
    if (meter && Number(meter[2]) > 0 && n >= width(note + label) + 16) {
      const used = Math.min(10, Math.round((Number(meter[1]) * 10) / Number(meter[2])))
      right =
        ' '.repeat(n - width(note + label) - 12) +
        this.color('━'.repeat(used), used >= 9 ? 'warn' : 'accent') +
        this.color('─'.repeat(10 - used), 'muted')
    }
    return this.color('● ', tone) + this.color(fit(note + label, n - 2), 'muted') + right
  }

  draw(view: View, force = false) {
    this.menuTarget = undefined
    const height = Math.max(1, this.out.rows ?? 24)
    const columns = Math.max(1, this.out.columns ?? 80)
    const n = Math.max(1, columns - 2)
    const review = view.review
    if (!review) this.review = undefined
    if (!this.usable(!!review)) {
      const small = fit('请放大窗口 · Ctrl+C 退出', Math.max(0, columns - 1))
      this.flush([small], '', force, false)
      return
    }
    if (review) {
      const { body, range } = this.approval(review, n, height - 3)
      const title = this.color(fit('确认 · ' + single(review.title), n), 'warn', true)
      const info = this.color(fit(range + '  ·  ' + single(view.status), n), 'muted')
      while (body.length < height - 3) body.push('')
      const decision = 'F8 同意  ·  N/Esc 拒绝'
      const keys = n >= width(decision) + 18 ? decision + '  ·  PgUp/PgDn 滚动' : decision
      this.flush([title, info, ...body, this.color(fit(keys, n), 'warn')], '', force)
      return
    }

    const title = this.color('◆ aicode', 'accent', true) + '  ' + fit(single(view.title), n - 10)
    const hint = this.color(fit(single(view.menu?.hint ?? view.hint), n), 'muted')
    if (view.reading && !view.menu) {
      const body = this.transcript(view, n, height - 3)
      while (body.length < height - 3) body.push('')
      this.flush([title, this.status(view.status, n, true), ...body, hint], '', force)
      return
    }
    const { text, cursor } = view.editor
    const editor = wrap(safe(text), n - 2, safe(text.slice(0, cursor)).length)
    const count = Math.max(1, Math.min(5, Math.floor(height / 4)))
    const start = Math.max(0, editor.row - count + 1)
    const input = editor.rows
      .slice(start, start + count)
      .map((s, i) => this.color(i === 0 ? (start ? '↑ ' : '› ') : '  ', 'accent', true) + s)
    const widgets = (view.menu ? [] : (view.widgets ?? []))
      .slice(0, Math.max(0, Math.min(6, height - input.length - 6)))
      .map((s) => this.color(fit(single(s), n), 'accent'))
    const available = height - input.length - 4 - widgets.length
    const images =
      this.inlineImages && !view.menu
        ? preview(
            this.graphics,
            view.images,
            n,
            Math.min(6, Math.floor(height / 5), available - 3),
            this.preview,
          )
        : undefined
    const space = Array<string>(images?.rows ?? 0).fill('')
    const capacity = available - space.length
    const inline = view.menu?.inline
    const menu = view.menu && this.menu(view.menu, n, inline ? Math.min(6, capacity) : capacity)
    this.menuTarget = menu?.target
    const body =
      menu && !inline ? menu.body : this.transcript(view, n, capacity - (menu?.body.length ?? 0))
    if (inline && menu) {
      menu.target.y += body.length
      body.push(...menu.body)
    }
    while (body.length < capacity) body.push('')
    const info = menu && capacity === 1 ? menu.heading : this.status(view.status, n, !menu)
    const rule = this.color('─'.repeat(n), 'muted')
    const row = menu?.queryColumn ? 4 : height - input.length + editor.row - start
    const col = menu?.queryColumn ?? 4 + editor.x
    const at = `\x1b[${row};${col}H\x1b[?25h`
    this.flush(
      [title, info, ...space, ...body, ...widgets, rule, ...input, hint],
      at,
      force,
      true,
      images,
    )
  }
  private flush(rows: string[], cursor: string, force: boolean, margin = true, images?: Preview) {
    const refresh = force || this.previous.length !== rows.length || images !== this.preview
    let patch = refresh ? (this.preview?.clear ?? '') + '\x1b[2J' : ''
    rows.forEach((line, i) => {
      if (refresh || this.previous[i] !== line)
        patch += '\x1b[' + (i + 1) + ';1H\x1b[2K' + (margin ? ' ' : '') + line
    })
    if (refresh && images) patch += images.draw
    this.preview = images
    this.previous = rows
    if (patch || cursor !== this.cursor) this.out.write('\x1b[?25l' + patch + cursor)
    this.cursor = cursor
  }
}
