import type { Message } from '../contracts.ts'
import type { Outcome } from './tools.ts'

export const minSharedOutput = 160

interface Read {
  file: string
  version: string
  output: string
  lines(): string[]
  edit?: (messages: readonly Message[], index: number) => boolean
}
type Retained = Read & { message: Message; intact?: (view?: readonly Message[]) => boolean }

// Plugins may redact assistant arguments after a snapshot is rendered.
// Never restore bytes they hid or keep a pointer to a removed edit.
const references = new WeakMap<
  Message,
  { label: string; intact: (view: readonly Message[]) => boolean }
>()
export function checkReferences(messages: readonly Message[]) {
  for (const message of messages) {
    if (message.role !== 'tool') continue
    const ref = references.get(message)
    if (ref && !ref.intact(messages)) {
      message.content = message.content.replace(
        ref.label,
        '[Omitted lines unavailable after context change]',
      )
      references.delete(message)
    }
  }
}

// Trust workspace receipts, never a tool name or text pattern.
const confirmed = new WeakMap<Outcome, Read>()
export function confirmVersion(
  result: Outcome,
  file: string,
  version: string,
  rewrite?: { intact: NonNullable<Read['edit']>; numberedRows(): string[] },
) {
  const output = result.content
  if (!rewrite && output.length < minSharedOutput) return
  // Only materialize rows when comparing versions. Rewrites have no header.
  let rows: string[] | undefined
  confirmed.set(result, {
    file,
    version,
    output,
    edit: rewrite?.intact,
    lines: () => (rows ??= rewrite ? ['', ...rewrite.numberedRows()] : output.split('\n')),
  })
}

export function retainedReads(results: readonly Outcome[], messages: readonly Message[]) {
  const reads: Retained[] = []
  for (const [index, result] of results.entries()) {
    const read = confirmed.get(result)
    const message = messages[index + 1]
    if (!read || !result.ok || message?.role !== 'tool' || message.content !== result.content)
      continue
    const edit = read.edit
    if (!edit) {
      if (message.content === read.output) reads.push({ ...read, message })
      continue
    }
    // Edit receipts may have TS diagnostics appended. Keep all of them.
    const output = message.content
    if (output !== read.output && !output.startsWith(read.output + '\n')) continue
    const assistant = messages[0]!
    reads.push({
      ...read,
      output,
      message,
      intact: (view) => {
        if (!view) return edit(messages, index)
        const start = view.indexOf(assistant)
        if (start < 0) return false
        const visible = view.slice(start, start + index + 2)
        const receipt = visible[index + 1]
        return (
          !!receipt &&
          edit(visible, index) &&
          (receipt.content === output || receipt.content.startsWith(output + '\n'))
        )
      },
    })
  }
  return reads
}

interface Block {
  messages: readonly Message[]
  reads?: readonly Retained[]
}

// Keep the original header and every differing numbered line. Always refer
// directly to a complete, newer version within this user turn, never a delta.
export function olderReads(blocks: readonly Block[]) {
  if (blocks.length < 2) return
  const latest = new Map<string, Retained>()
  const pairs = new Map<Retained, Retained>()
  for (let i = blocks.length - 1; i >= 0; i--) {
    const block = blocks[i]!
    if (block.messages[0]?.role === 'user') latest.clear()
    if (!block.reads?.length) continue
    for (const previous of block.reads) {
      const current = latest.get(previous.file)
      if (current && !previous.edit) pairs.set(previous, current)
    }
    // Leave all reads in the most recent batch intact.
    for (let j = block.reads.length - 1; j >= 0; j--) {
      const read = block.reads[j]!
      if (!latest.has(read.file)) latest.set(read.file, read)
    }
  }
  if (!pairs.size) return
  // Repeated outputs belong to the exact-reference mechanism. Require both
  // original messages to still carry their own complete, unmodified bytes.
  const unique = new Map<string, Message | undefined>()
  for (const block of blocks) {
    for (const m of block.messages)
      if (m.role === 'tool') unique.set(m.content, unique.has(m.content) ? undefined : m)
  }
  const changes = new Map<Message, Message>()
  for (const [previous, current] of pairs) {
    if (
      unique.get(previous.output) !== previous.message ||
      unique.get(current.output) !== current.message ||
      current.intact?.() === false
    )
      continue
    const lines = current.lines()
    const kept = previous.lines().filter((line, n) => !n || line !== lines[n])
    const target = current.edit ? 'edit.new ' : ''
    const label = '[Omitted lines match ' + target + current.version + ' by line number]'
    kept.splice(1, 0, label)
    const text = kept.join('\n')
    // Replacing whole lines with one ASCII label saves at least as many JSON bytes.
    if (previous.output.length - text.length >= minSharedOutput / 2) {
      const message = { ...previous.message, content: text }
      if (current.intact) references.set(message, { label, intact: current.intact })
      changes.set(previous.message, message)
    }
  }
  return changes
}
