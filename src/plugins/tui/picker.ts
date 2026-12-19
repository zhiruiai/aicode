import { relative, sep } from 'node:path'
import type { Key } from 'node:readline'
import { printable } from '../redaction.ts'
import { walk } from '../workspace/scan.ts'
import type { MenuView } from './screen.ts'

export interface Choice {
  label: string
  search?: string
  choose: () => void
}

export interface MenuControls {
  hint: string
  hidden: ReadonlySet<number>
  initial?: { index: number; query: string }
  // Return true to select the original row and continue in a different panel.
  key(key: Key, index: number | undefined, query: string): string | true | undefined
}

const segmenter = new Intl.Segmenter()
const shortcut = '↑↓ 选择 · 输入筛选 · Enter 确认 · Esc 返回'

export class Picker {
  private all: Choice[] = []
  private matches: Choice[] = []
  private pending?: AbortController
  private cancel?: () => void
  private controls?: MenuControls
  view?: MenuView

  get scanning() {
    return !!this.pending
  }

  close(chosen = false) {
    if (!chosen) this.cancel?.()
    this.cancel = undefined
    this.controls = undefined
    this.pending?.abort()
    this.pending = undefined
    this.view = undefined
    this.matches = []
    this.all = []
  }

  open(title: string, items: Choice[], query = '', controls?: MenuControls, cancel?: () => void) {
    this.close()
    this.cancel = cancel
    this.all = items
    this.controls = controls
    this.view = { title, items: [], selected: 0, query: '', hint: controls?.hint ?? shortcut }
    const initial = controls?.initial
    this.filter(initial?.query ?? query, initial && items[initial.index])
  }

  // A new key or an approval must not be overwritten by a late filesystem scan.
  async files(root: string, signal: AbortSignal, token: string, choose: (path: string) => void) {
    this.close()
    const controller = new AbortController()
    this.pending = controller
    const scan = AbortSignal.any([controller.signal, signal])
    const prefix = token.slice(1).replaceAll('\\', '/').toLowerCase()
    const items: string[] = []
    let partial = false
    try {
      for await (const path of walk(root, scan)) {
        if (!path) {
          partial = true
          break
        }
        const name = relative(root, path).split(sep).join('/')
        if (!/[\p{Cc}\p{Bidi_Control}]/u.test(name) && name.toLowerCase().includes(prefix))
          items.push(name)
      }
    } catch (error) {
      if (!scan.aborted) {
        this.pending = undefined
        throw error
      }
    }
    if (scan.aborted) return
    this.pending = undefined
    if (items.length === 1 && !partial && prefix) return choose(items[0]!)
    items.sort((a, b) => a.length - b.length || a.localeCompare(b))
    this.open(
      '选择文件' + (partial ? ' · 部分结果' : ''),
      items.map((name) => ({ label: name, choose: () => choose(name) })),
    )
  }

  private filter(query: string, selected?: Choice) {
    if (!this.view) return
    this.view.query = query.slice(0, 160)
    const pattern = this.view.query.toLowerCase().trim().split(/\s+/).filter(Boolean)
    this.matches =
      pattern.length || this.controls?.hidden.size
        ? this.all.filter((item, i) => {
            if (this.controls?.hidden.has(i)) return false
            if (!pattern.length) return true
            const value = (item.search ?? item.label).toLowerCase()
            return pattern.every((q) => value.includes(q))
          })
        : this.all
    this.view.items = this.matches.map((x) => x.label)
    this.view.selected = selected ? Math.max(0, this.matches.indexOf(selected)) : 0
  }

  paste(value: string) {
    if (this.view) this.filter((this.view.query ?? '') + printable(value).replace(/\s+/g, ' '))
  }

  key(char: string | undefined, key: Key, rows: number) {
    const view = this.view
    if (!view) {
      if (!this.pending) return false
      if (key.name === 'return' || key.name === 'enter') return true
      this.close()
      return key.name === 'escape'
    }
    const { name, ctrl, meta, shift } = key
    const count = this.matches.length
    let accept = name === 'return' || name === 'enter'
    if (this.controls && (ctrl || meta || shift || /^f\d+$/.test(name ?? ''))) {
      const selected = this.matches[view.selected]
      const query = view.query ?? ''
      const action = this.controls.key(key, selected && this.all.indexOf(selected), query)
      if (action === true) accept = true
      else if (action !== undefined) {
        view.hint = action
        this.filter(query, selected)
        return true
      }
    }
    if (name === 'escape') this.close()
    else if (accept) {
      const item = this.matches[view.selected]
      if (item) {
        this.close(true)
        item.choose()
      }
    } else if (name === 'up' || name === 'down' || name === 'tab') {
      if (count) view.selected = (view.selected + (name === 'up' || shift ? -1 : 1) + count) % count
    } else if (name === 'pageup' || name === 'pagedown') {
      const move = Math.max(1, rows - 8) * (name === 'pageup' ? -1 : 1)
      view.selected = Math.max(0, Math.min(count - 1, view.selected + move))
    } else if (name === 'home') view.selected = 0
    else if (name === 'end') view.selected = Math.max(0, count - 1)
    else if (name === 'backspace') {
      const query = view.query ?? ''
      this.filter(query.slice(0, segmenter.segment(query).containing(query.length - 1)?.index ?? 0))
    } else if (ctrl && name === 'u') this.filter('')
    else if (char && !ctrl && !meta) this.paste(char)
    return true
  }
}
