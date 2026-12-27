import type { Key } from 'node:readline'
import { addAbortListener } from 'node:events'
import { Editor } from './editor.ts'
import type { MenuControls, Picker } from './picker.ts'
import { errorText } from '../../shared.ts'

export interface Panel {
  title: string
  render(columns: number, rows: number): readonly string[]
  // Return a value to finish. Escape is reserved for cancellation.
  key(key: Key, text?: string): string | undefined
}

export interface TerminalUI {
  select(
    title: string,
    labels: readonly string[],
    controls?: MenuControls & { folded?: ReadonlySet<number> },
  ): Promise<number | undefined>
  input(
    title: string,
    options?: { secret?: boolean; initial?: string },
  ): Promise<string | undefined>
  custom(panel: Panel, signal?: AbortSignal): Promise<string | undefined>
  requestRender?(): void
  previewTool?(id: string, name: string, render: (mask: (s: string) => string) => string): void
  setDraft(text: string): void
  notify(message: string): void
  setStatus(id: string, text?: string): () => void
  setWidget(id: string, lines?: readonly string[]): () => void
  setEditor(factory: () => Editor): () => void
  registerShortcut(key: string, command: string): () => void
}
declare module 'cordis' {
  interface Context {
    ui: TerminalUI
  }
}
type Overlay = {
  title: string
  editor: Editor
  secret: boolean
  panel?: Panel
  done: (v?: string) => void
}
interface Host {
  picker: Picker
  available(): boolean
  setDraft(text: string): void
  editor(factory: () => Editor): void
  addKey(key: string, command: string): () => void
}

export function terminalUI(
  redraw: () => void,
  mask: (v: string) => string,
  notify: (v: string) => void,
) {
  let host: Host | undefined
  let overlay: Overlay | undefined
  let selecting = false
  const status = new Map<string, readonly string[]>()
  const widgets = new Map<string, readonly string[]>()
  const keys = new Map<string, { cmd: string; release?: () => void }>()
  let factory: (() => Editor) | undefined
  function put(map: typeof status, id: string, lines?: readonly string[]) {
    const entry = lines?.slice(0, 6).map((s) => mask(s).slice(0, 4096))
    if (entry?.length) map.set(id, entry)
    else map.delete(id)
    redraw()
    return () => {
      if (map.get(id) === entry) map.delete(id)
      redraw()
    }
  }
  function active() {
    if (!host || !host.available() || selecting || overlay || host.picker.view)
      throw Error('当前无法打开交互面板')
    return host
  }
  function prompt(title: string, initial = '', secret = false, panel?: Panel) {
    active().picker.close()
    const editor = new Editor()
    if (!editor.setDraft(initial)) throw Error('输入过长')
    const result = Promise.withResolvers<string | undefined>()
    overlay = {
      title: mask(title),
      editor,
      secret,
      panel,
      done(value) {
        overlay = undefined
        result.resolve(value)
        redraw()
      },
    }
    redraw()
    return result.promise
  }
  const api: TerminalUI = {
    async select(title, labels, controls) {
      const { picker } = active()
      const choice = Promise.withResolvers<number | undefined>()
      selecting = true
      try {
        picker.open(
          mask(title),
          labels.map((text, i) => {
            const label = mask(text)
            return {
              search: label,
              get label() {
                return controls?.folded?.has(i) ? '▸ ' + label : label
              },
              choose: () => choice.resolve(i),
            }
          }),
          undefined,
          controls && {
            hint: mask(controls.hint),
            hidden: controls.hidden,
            initial: controls.initial,
            key(key, i, query) {
              try {
                const status = controls.key(key, i, query)
                return typeof status === 'string' ? mask(status) : status
              } catch (error) {
                return mask(errorText(error))
              }
            },
          },
          () => choice.resolve(undefined),
        )
        redraw()
        return await choice.promise
      } finally {
        selecting = false
        redraw()
      }
    },
    input: (title, options) => prompt(title, options?.initial, options?.secret),
    async custom(panel, signal) {
      if (signal?.aborted) return
      const result = prompt(panel.title, '', false, panel)
      using _close =
        signal &&
        addAbortListener(signal, () => {
          if (overlay?.panel === panel) overlay.done()
        })
      return await result
    },
    requestRender: redraw,
    setDraft(text) {
      if (!host) throw Error('终端尚未启动')
      host.setDraft(text)
    },
    notify(text) {
      notify(mask(text))
      redraw()
    },
    setStatus: (id, text) => put(status, id, text ? [text] : undefined),
    setWidget: (id, lines) => put(widgets, id, lines),
    setEditor(create) {
      if (factory) throw Error('已注册编辑器')
      host?.editor(create)
      factory = create
      return () => {
        if (factory === create) {
          factory = undefined
          host?.editor(() => new Editor())
        }
      }
    },
    registerShortcut(key, cmd) {
      if (keys.has(key)) throw Error('重复快捷键')
      const entry = { cmd, release: host?.addKey(key, cmd) }
      keys.set(key, entry)
      return () => {
        if (keys.get(key) === entry) {
          keys.delete(key)
          entry.release?.()
        }
      }
    },
  }
  function cancel() {
    overlay?.done()
    if (selecting) host?.picker.close()
  }
  return {
    api,
    cancel,
    bind(target: Host) {
      host = target
      if (factory) target.editor(factory)
      for (const [key, item] of keys) item.release = target.addKey(key, item.cmd)
    },
    close() {
      cancel()
      for (const item of keys.values()) item.release?.()
      host = undefined
    },
    get status() {
      return [...status.values()].flat().join(' · ')
    },
    get widgets() {
      return [...widgets.values()].flat()
    },
    get overlay() {
      return !!overlay
    },
    paste(value: string) {
      if (!overlay || overlay.panel) return
      const text = value.replace(/\r?\n$/, '')
      if (/[\r\n]/.test(text) || !overlay.editor.paste(text)) notify('输入框只接受一行，未粘贴')
    },
    view(columns: number, rows: number) {
      if (!overlay) return
      const { title, editor, secret, panel } = overlay
      let lines: string[] = []
      if (panel) {
        try {
          lines = panel
            .render(columns - 2, Math.max(1, rows - 5))
            .slice(0, rows)
            .map((s) => mask(s))
        } catch (err) {
          notify(errorText(err))
          overlay.done()
          return
        }
      }
      return {
        title,
        lines,
        editor: secret
          ? {
              text: '•'.repeat(Math.min(24, editor.text.length)),
              cursor: Math.min(24, editor.cursor),
            }
          : editor,
      }
    },
    key(char: string | undefined, key: Key) {
      if (!overlay) return false
      const { panel, editor, done } = overlay
      if (key.name === 'escape' || (key.ctrl && key.name === 'c')) done()
      else if (panel) {
        try {
          const v = panel.key(key, char)
          if (v !== undefined) done(v)
        } catch (err) {
          notify(errorText(err))
          done()
        }
      } else if (key.name === 'return' || key.name === 'enter') done(editor.text)
      else if (!editor.edit(char, key)) notify('输入过长')
      redraw()
      return true
    },
  }
}
