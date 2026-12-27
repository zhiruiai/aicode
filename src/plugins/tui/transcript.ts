import type { redactor } from '../redaction.ts'
import type { ToolCall } from '../../contracts.ts'
import { clip, toolArgs } from '../../shared.ts'
import type { AgentEvent } from '../agent.ts'
import type { Block } from './screen.ts'
export function transcript({ mask, chunk }: ReturnType<typeof redactor>) {
  const blocks: Block[] = []
  const tools = new Map<ToolCall, { start: number; block: Block; preview?: string }>()
  const workers = new Map<number, Block>()
  let stream: Block | undefined
  let chars = 0
  const size = (b: Block) => b.text.length + (b.detail?.length ?? 0)
  // Repeated /log output can dwarf the rest of a session. Keep the latest item intact.
  function trim(delta: number) {
    chars += delta
    while (blocks.length > 180 || (blocks.length > 1 && chars > 2 * 1024 * 1024))
      chars -= size(blocks.shift()!)
  }
  function add(text: string, tone: Block['tone'] = 'muted', detail?: string) {
    const item = { text: mask(text), tone, detail: detail && mask(detail) }
    blocks.push(item)
    trim(size(item))
    return item
  }
  function replace(before: Block, after: Block) {
    const i = blocks.indexOf(before)
    if (i >= 0) {
      blocks[i] = after
      trim(size(after) - size(before))
    }
    return after
  }
  return {
    blocks,
    add,
    reset() {
      blocks.length = 0
      chars = 0
    },
    finish(answer?: string) {
      chunk()
      if (answer) {
        if (stream) replace(stream, { text: mask(answer), tone: 'text' })
        else add(answer, 'text')
      }
      stream = undefined
      // Cancellation can skip tool/end even after a side effect has taken place.
      for (const { block } of tools.values())
        replace(block, { text: '△' + block.text.slice(1) + '  ·  未收到工具结果', tone: 'warn' })
      tools.clear()
      workers.clear()
    },
    event(event: AgentEvent) {
      if (event.type === 'text') {
        const delta = chunk(event.text)
        if (!delta) return
        stream = stream
          ? replace(stream, { text: clip(stream.text + delta, 48000), tone: 'text' })
          : add(delta, 'text')
      } else if (event.type === 'tools' || (event.type === 'step' && event.split)) {
        const tail = chunk()
        if (tail && stream) replace(stream, { text: stream.text + tail, tone: 'text' })
        else if (tail) add(tail, 'text')
        stream = undefined
        if (event.type === 'step')
          add('达到单次输出上限，已丢弃未完成的调用，正在分步继续。', 'warn')
      }
    },
    start(call: ToolCall) {
      let label = call.name
      const args = toolArgs(call)
      if (typeof args?.path === 'string') label += '  ' + args.path
      else if (call.name === 'run' && typeof args?.program === 'string')
        label += '  ' + args.program
      tools.set(call, { start: performance.now(), block: add('◌ ' + label, 'accent') })
    },
    previewTool(id: string, name: string, render: (redact: typeof mask) => string) {
      for (const [call, item] of tools) {
        if (call.id !== id || call.name !== name) continue
        item.preview = clip(mask(render(mask)).trim(), 512)
        return
      }
    },
    end(call: ToolCall, ok: boolean, content: string) {
      const item = tools.get(call)
      if (!item) return
      const elapsed = Math.round(performance.now() - item.start)
      replace(item.block, {
        tone: ok ? 'success' : 'error',
        text:
          (ok ? '✓' : '×') +
          item.block.text.slice(1) +
          `  ·  ${elapsed}ms` +
          (ok && item.preview ? '\n│ ' + item.preview.replaceAll('\n', '\n│ ') : ''),
        detail: clip(mask(content), 16000),
      })
      tools.delete(call)
    },
    worker(index: number, role: string, state: string) {
      const label = `  └ ${index + 1}  ${role}  ·  ${state}`
      const prev = workers.get(index)
      if (prev && state !== 'running')
        replace(prev, { text: label, tone: state === 'done' ? 'success' : 'error' })
      else workers.set(index, add(label))
    },
  }
}
