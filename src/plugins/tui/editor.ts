import type { Key } from 'node:readline'
import width from 'string-width'
import { printable } from '../redaction.ts'

const segmenter = new Intl.Segmenter()
const maxLength = 32768
const historyLimit = 100

type Snapshot = { text: string; cursor: number }
function draft(text: string) {
  return { text, cursor: text.length, undo: [] as Snapshot[], redo: [] as Snapshot[] }
}

function clean(raw: string) {
  return printable(raw.toWellFormed().replace(/\r\n?/g, '\n')).replaceAll('\t', '  ')
}

// Other clients and imported conversations can contain literal prompts that
// happen to be local TUI commands. Keep the protective prefix visible.
export function recalledPrompt(raw: string) {
  const text = clean(raw)
  return /^\s*[!/]/.test(text) ? '请处理以下原始问题\n' + text : text
}

function lineStart(text: string, at: number) {
  return at === 0 ? 0 : text.lastIndexOf('\n', at - 1) + 1
}
function lineEnd(text: string, at: number) {
  const end = text.indexOf('\n', at)
  return end < 0 ? text.length : end
}

export class Editor {
  private history: string[] = []
  private index = 0
  private pending = draft('')
  private active = this.pending
  private column?: number

  recent() {
    return this.history.toReversed()
  }
  get text() {
    return this.active.text
  }
  get cursor() {
    return this.active.cursor
  }
  setDraft(raw: string) {
    const text = clean(raw)
    if (text.length > maxLength) return false
    this.index = this.history.length
    this.active = this.pending = draft(text)
    this.column = undefined
    return true
  }

  private snapshot() {
    return { text: this.text, cursor: this.cursor }
  }
  private restore(from: Snapshot[], to: Snapshot[]) {
    const previous = from.pop()
    if (!previous) return
    to.push(this.snapshot())
    Object.assign(this.active, previous)
  }
  private insert(raw: string, from = this.cursor, to = this.cursor) {
    const value = clean(raw)
    if (this.text.length + value.length - (to - from) > maxLength) return false
    if (from === to && !value) return true
    const state = this.active
    state.undo.push(this.snapshot())
    if (state.undo.length > historyLimit) state.undo.shift()
    state.redo.length = 0
    this.column = undefined
    state.text = this.text.slice(0, from) + value + this.text.slice(to)
    state.cursor = from + value.length
    // Inserting a joiner or deleting a separator can merge adjacent graphemes.
    if (state.cursor && state.cursor < state.text.length) {
      const part = segmenter.segment(state.text).containing(state.cursor - 1)!
      state.cursor = part.index + part.segment.length
    }
    return true
  }
  paste(raw: string) {
    return this.insert(raw)
  }
  submit() {
    const value = this.text.trim()
    if (value && value !== this.history.at(-1) && !/^\/login\b/i.test(value))
      this.history.push(value)
    if (this.history.length > historyLimit) this.history.shift()
    this.setDraft('')
    return value
  }
  get token() {
    return /(?:^|\s)(@[^\s]*|^\/[\w:-]*)$/u.exec(this.text.slice(0, this.cursor))?.[1]
  }
  complete(token: string, value: string) {
    if (token !== this.token) return
    const text = token.startsWith('@')
      ? '@' + (/\s/u.test(value) ? JSON.stringify(value) : value)
      : value
    this.insert(text + ' ', this.cursor - token.length)
  }

  // Word motion and Ctrl+W skip whitespace, then consume one non-space run.
  private adjacent(direction: -1 | 1, word = false) {
    const segments = segmenter.segment(this.text)
    let at = this.cursor
    let inWord = false
    for (;;) {
      const part = segments.containing(direction < 0 ? at - 1 : at)
      if (!part) break
      if (/^\s/u.test(part.segment)) {
        if (inWord) break
      } else inWord = true
      at = direction < 0 ? part.index : part.index + part.segment.length
      if (!word) break
    }
    return at
  }
  private vertical(direction: -1 | 1) {
    const { text, cursor } = this
    const start = lineStart(text, cursor)
    const end = lineEnd(text, cursor)
    if (direction < 0 ? start === 0 : end === text.length) {
      const index = this.index + direction
      if (index < 0 || index > this.history.length) return
      this.index = index
      this.active = index === this.history.length ? this.pending : draft(this.history[index]!)
      this.column = undefined
      return
    }
    // Remember the terminal column across short, empty and double-width lines.
    this.column ??= width(text.slice(start, cursor))
    const from = direction < 0 ? lineStart(text, start - 1) : end + 1
    const to = direction < 0 ? start - 1 : lineEnd(text, end + 1)
    let remaining = this.column
    this.active.cursor = from
    for (const { segment } of segmenter.segment(text.slice(from, to))) {
      remaining -= width(segment)
      if (remaining < 0) break
      this.active.cursor += segment.length
    }
  }

  edit(char: string | undefined, key: Key) {
    const { name, ctrl } = key
    if (name === 'up' || name === 'down') {
      this.vertical(name === 'up' ? -1 : 1)
      return true
    }
    this.column = undefined
    const state = this.active
    if (ctrl && name === 'z') this.restore(state.undo, state.redo)
    else if (ctrl && name === 'y') this.restore(state.redo, state.undo)
    else if (ctrl && name === 'u') this.insert('', 0, this.text.length)
    else if (ctrl && name === 'w') this.insert('', this.adjacent(-1, true))
    else if (ctrl && name === 'k') {
      const end = lineEnd(this.text, this.cursor)
      this.insert('', this.cursor, end === this.cursor && end < this.text.length ? end + 1 : end)
    } else if (name === 'left') state.cursor = this.adjacent(-1, ctrl)
    else if (name === 'right') state.cursor = this.adjacent(1, ctrl)
    else if (ctrl && name === 'a') state.cursor = 0
    else if (ctrl && name === 'e') state.cursor = this.text.length
    else if (name === 'home') state.cursor = lineStart(this.text, this.cursor)
    else if (name === 'end') state.cursor = lineEnd(this.text, this.cursor)
    else if (name === 'backspace') this.insert('', this.adjacent(-1))
    else if (name === 'delete') this.insert('', this.cursor, this.adjacent(1))
    else if (name === 'enter' || name === 'return') return this.insert('\n')
    else if (char && !ctrl && !key.meta) return this.paste(char)
    return true
  }
}
