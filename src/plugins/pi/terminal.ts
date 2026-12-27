import { stripVTControlCharacters } from 'node:util'
import { historyMask } from '../redaction.ts'
import type { TerminalUI } from '../tui/ui.ts'
import { maskedJson } from './ui.ts'

interface Component {
  render(width: number): string[]
  handleInput?(data: string): void
  invalidate?(): void
  dispose?(): void
}
type Factory = (
  tui: { requestRender(): void },
  theme: typeof mono,
  keys: undefined,
  done: (result: unknown) => void,
) => Component | Promise<Component>

// AICode owns terminal styles. Components supply text, never terminal control sequences.
const plain = (text: string) => text
const color = (_name: string, text: string) => text
const mono = {
  fg: color,
  bg: color,
  bold: plain,
  dim: plain,
  italic: plain,
  underline: plain,
  strikethrough: plain,
}

export interface Renderers {
  name: string
  renderCall?(args: unknown, theme: typeof mono, context: object): Component
  renderResult?(result: unknown, options: object, theme: typeof mono, context: object): Component
}

function snapshot(component?: Component) {
  try {
    return component?.render(80).slice(0, 2).map(stripVTControlCharacters).join('\n').trimEnd()
  } finally {
    component?.dispose?.()
  }
}

// Render a compact preview only after successful dispatch. The model and the
// expanded transcript keep the original receipt, even if a renderer fails.
export function preview(
  ui: TerminalUI,
  tool: Renderers,
  cwd: string,
  id: string,
  args: unknown,
  result: unknown,
) {
  try {
    if (!tool.renderCall && !tool.renderResult) return
    ui.previewTool?.(id, tool.name, (mask) => {
      const clean = historyMask(mask)
      const json = JSON.stringify({ args, result })
      if (json.length > 256 * 1024) return ''
      const copy = maskedJson(json, clean)
      const options = { expanded: false, isPartial: false }
      const context = {
        ...options,
        cwd: clean(cwd),
        toolCallId: clean(id),
        args: copy.args,
        state: {},
        executionStarted: true,
        argsComplete: true,
        showImages: false,
        isError: false,
        outputPad: 0,
      }
      return [
        snapshot(tool.renderCall?.(copy.args, mono, context)),
        snapshot(tool.renderResult?.(copy.result, options, mono, context)),
      ]
        .filter(Boolean)
        .join('\n')
    })
  } catch {
    // A malformed component must not turn a successful tool into a failed call.
  }
}

export function terminal(ui: TerminalUI) {
  return {
    async select(title: string, options: string[]) {
      const index = await ui.select(title, options)
      return index === undefined ? undefined : options[index]
    },
    confirm: async (title: string, message: string) =>
      (await ui.select(title + '\n' + message, ['Yes', 'No'])) === 0,
    input: (title: string) => ui.input(title),
    editor: (title: string, initial?: string) => ui.input(title, { initial }),
    notify: ui.notify,
    setEditorText: ui.setDraft,
    setStatus: ui.setStatus,
    setWidget: ui.setWidget,
    theme: mono,
    async custom(factory: Factory, options?: { overlay?: boolean }) {
      if (options?.overlay) throw Error('Pi floating overlays are unsupported')
      const closed = new AbortController()
      let result: unknown
      const requestRender = () => {
        if (!closed.signal.aborted) ui.requestRender?.()
      }
      const component = await factory({ requestRender }, mono, undefined, (value) => {
        if (closed.signal.aborted) return
        result = value
        closed.abort()
      })
      try {
        let width: number | undefined
        await ui.custom(
          {
            title: 'Pi · 扩展面板',
            render(columns, rows) {
              if (width !== columns) component.invalidate?.()
              width = columns
              return component.render(columns).slice(0, rows).map(stripVTControlCharacters)
            },
            key(key) {
              if (key.sequence) component.handleInput?.(key.sequence)
              return undefined
            },
          },
          closed.signal,
        )
        return result
      } finally {
        closed.abort()
        component.dispose?.()
      }
    },
  }
}
