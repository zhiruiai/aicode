import { randomUUID } from 'node:crypto'
import { addAbortListener } from 'node:events'
import { redactor } from '../redaction.ts'

export type Send = (event: object) => void
type Options = { signal?: AbortSignal; timeout?: number }
type Reply = { id?: unknown; value?: unknown; confirmed?: unknown; cancelled?: unknown }

export function maskedJson(json: string, mask: (s: string) => string) {
  return JSON.parse(json, (key, v) =>
    mask(key) !== key ? undefined : typeof v === 'string' ? mask(v) : v,
  )
}

export function piUi() {
  const pending = new Map<string, (reply: Reply) => void>()
  let output: Send | undefined
  const { mask } = redactor()
  function clean(value: object) {
    return maskedJson(JSON.stringify(value), mask)
  }
  function post(method: string, fields: object, id: string = randomUUID()) {
    output?.({ type: 'extension_ui_request', id, method, ...clean(fields) })
  }
  async function ask(method: string, fields: object, options?: Options) {
    const { signal } = options ?? {}
    if (!output || signal?.aborted || pending.size >= 16) return
    const id = randomUUID()
    const answer = Promise.withResolvers<Reply>()
    const timeout = Math.min(600000, Math.max(1, options?.timeout ?? 600000))
    const cancel = () => answer.resolve({ cancelled: true })
    using _listener = signal && addAbortListener(signal, cancel)
    const timer = setTimeout(cancel, timeout)
    pending.set(id, answer.resolve)
    try {
      post(method, { ...fields, timeout }, id)
      const result = await answer.promise
      if (!result.cancelled && !signal?.aborted) return result
      return undefined
    } finally {
      pending.delete(id)
      clearTimeout(timer)
    }
  }
  const value = (reply?: Reply) => (typeof reply?.value === 'string' ? reply.value : undefined)
  function cancel() {
    for (const resolve of pending.values()) resolve({ cancelled: true })
    pending.clear()
  }
  return {
    progress(toolCallId: string, toolName: string, partialResult: unknown) {
      output?.({
        type: 'tool_execution_update',
        toolCallId: mask(toolCallId),
        toolName: mask(toolName),
        ...clean({ partialResult }),
      })
    },
    connect(send: Send) {
      output = send
    },
    close() {
      output = undefined
      cancel()
    },
    cancel,
    respond(reply: Reply) {
      if (typeof reply.id === 'string') pending.get(reply.id)?.(reply)
    },
    controls: {
      async select(title: string, options: string[], opts?: Options) {
        const item = value(await ask('select', { title, options }, opts))
        return item !== undefined && options.includes(item) ? item : undefined
      },
      async confirm(title: string, message: string, opts?: Options) {
        return (await ask('confirm', { title, message }, opts))?.confirmed === true
      },
      async input(title: string, placeholder?: string, opts?: Options) {
        return value(await ask('input', { title, placeholder }, opts))
      },
      async editor(title: string, prefill?: string) {
        return value(await ask('editor', { title, prefill }))
      },
      notify: (message: string, notifyType = 'info') => post('notify', { message, notifyType }),
      setTitle: (title: string) => post('setTitle', { title }),
      setEditorText: (text: string) => post('set_editor_text', { text }),
      setStatus: (statusKey: string, statusText?: string) =>
        post('setStatus', { statusKey, statusText }),
      setWidget: (widgetKey: string, widgetLines?: string[], options?: { placement?: string }) => {
        if (widgetLines === undefined || Array.isArray(widgetLines))
          post('setWidget', { widgetKey, widgetLines, widgetPlacement: options?.placement })
      },
    },
  }
}
export type PiUI = ReturnType<typeof piUi>
