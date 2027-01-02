import { posix } from 'node:path'
import type { ImageAttachment, Message, ToolCall, ToolSpec } from '../contracts.ts'
import { estimate, toolArgs } from '../shared.ts'
import { inlineChecks, type Outcome } from './tools.ts'

export const minSharedOutput = 160
// Native workspace schemas treat object keys as unordered fields.
export const workspaceArgumentSpecs = new WeakSet<object>()
export const patchSpecs = new WeakMap<object, () => ToolSpec>()
export type Revision = Pick<SavedWrite, 'file' | 'version'>
export const writtenRevisions = new WeakMap<Outcome, Revision>()
// Rendered tool output is request-local. Never serialize pixels into a session.
interface Preview {
  content: string
  images: ImageAttachment[]
  scripts?: { text: string }[]
}
export const previews = new WeakMap<Outcome, Preview>()

// A verification plugin may append a durable receipt after the read finishes.
export const transientReads = new WeakMap<Outcome, { content: string; verified: boolean }>()
export const batchChecks = new WeakMap<ToolCall, { multiple: boolean; answer?: string }>()
export const submittedReplies = new WeakMap<
  Outcome,
  {
    before: string
    answer: string
    source?: string
    previous?: string
    revision?: string
    retryReceipt?: string
  }
>()
export const checkedWrites = new WeakMap<
  Outcome,
  { before: string; content: string; answer?: string }
>()
// Only the tool that verified the receipt can shorten its model-facing call.
export const replayCalls = new WeakMap<Outcome, (call: ToolCall, budget?: number) => ToolCall>()
interface SavedWrite {
  path: string
  file: string
  version: string
  raw: string
  receipt: string
  reviewed?: string
}
export const savedWrites = new WeakMap<ToolCall, SavedWrite>()
// A projected call can certify its individual edits only against this exact group receipt.
export const replayGroups = new WeakMap<ToolCall, (receipt: Outcome, parts: Outcome[]) => void>()

// A projected call cannot authorize a whole-file edit. Keep the original transaction intact.
function projectWrite(
  reply: Message | undefined,
  receipt: string | undefined,
  select: (saved: SavedWrite) => string | undefined,
) {
  if (reply?.role !== 'assistant' || reply.calls.length !== 1) return
  const call = reply.calls[0]!
  const saved = call.name === 'write' && savedWrites.get(call)
  if (!saved || saved.raw !== call.arguments || saved.receipt !== receipt) return
  const content = select(saved)
  if (!content) return
  const compact = { ...call, arguments: JSON.stringify({ path: saved.path, content }) }
  const savings = estimate(call) - estimate(compact)
  if (savings <= 0) return
  return { message: { ...reply, calls: [compact] }, savings, saved }
}

// Only the snapshot actually selected for visual review can retain its projection.
export const reviewedPages = new WeakMap<Message, () => void>()

export function reviewedWrite(reply: Message | undefined, preview: Preview) {
  const { scripts } = preview
  if (!scripts?.length) return
  const content = '[Saved page, inline scripts only]\n' + scripts.map((s) => s.text).join('\n')
  const projected = projectWrite(reply, preview.content, () => content)
  if (projected)
    reviewedPages.set(projected.message, () => {
      projected.saved.reviewed = content
    })
  return projected
}

interface Read {
  file: string
  version: string
  output: string
  start?: number
  lines(): string[]
  edit?: (messages: readonly Message[], index: number) => boolean
}
type Retained = Read & { message: Message; intact: (view?: readonly Message[]) => boolean }

// A plugin may redact either the referenced read or the edit after rendering.
// Never restore hidden bytes or keep a pointer to a missing version.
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
// An excerpt can share rows with a visible full read. It never proves a whole file.
const excerpts = new WeakMap<Outcome, Read>()
export function confirmExcerpt(result: Outcome, file: string, version: string, start: number) {
  const output = result.content
  excerpts.set(result, { file, version, start, output, lines: () => output.split('\n') })
}
type Source = { content: string; paths: string[]; files?: Read[] }
const groups = new WeakMap<Outcome, Source>()
const sources = new WeakMap<Message, Source>()

export function confirmedRead(result: Outcome) {
  return intactRead(result, confirmed.get(result)?.output ?? groups.get(result)?.content)
}

export function readSources(result: Outcome): readonly Read[] {
  if (!confirmedRead(result)) return []
  const read = confirmed.get(result)
  return read ? [read] : (groups.get(result)?.files ?? [])
}

function intactRead(result: Outcome, output?: string) {
  return result.ok && result.access === 'read' && !result.transformed && result.content === output
}

export function readsRevision(result: Outcome, revision: Revision) {
  const group = groups.get(result)
  const read =
    group?.paths.length === 1 && group.files?.length === 1
      ? group.files[0]
      : (confirmed.get(result) ?? excerpts.get(result))
  return (
    read?.file === revision.file &&
    read.version === revision.version &&
    intactRead(result, group?.content ?? read.output)
  )
}

export function confirmGroup(
  result: Outcome,
  results: Outcome[],
  paths: string[],
  published: readonly { file: string }[] = [],
) {
  if (
    !paths.length ||
    results.length !== paths.length ||
    results.some((r) => !r.ok || r.transformed || confirmed.get(r)?.output !== r.content)
  )
    return
  // Only whole files actually included in this receipt may replace older rows.
  const files = results
    .map((r) => confirmed.get(r)!)
    .filter((r) => published.some((p) => p.file === r.file))
  groups.set(result, { content: result.content, paths, files })
}

export function confirmVersion(
  result: Outcome,
  file: string,
  version: string,
  rewrite?: { intact: NonNullable<Read['edit']>; numberedRows(): string[] },
) {
  const output = result.content
  // Short files still provide edit evidence. Apply size thresholds only when folding rows.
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
    const read = confirmed.get(result) ?? excerpts.get(result)
    const message = messages[index + 1]
    if (!result.ok || message?.role !== 'tool' || message.content !== result.content) continue
    const group = groups.get(result)
    const edit = read?.edit
    const output = message.content
    const assistant = messages[0]!
    if (group) {
      if (result.transformed || group.content !== output) continue
      sources.set(message, group)
    } else if (
      !read ||
      (output !== read.output && !(edit && output.startsWith(read.output + '\n')))
    )
      continue
    else if (!edit && assistant.role === 'assistant') {
      const call = assistant.calls[index]
      const path = call?.name === 'read' && toolArgs(call)?.path
      if (typeof path === 'string') sources.set(message, { content: output, paths: [path] })
    }
    const intact: Retained['intact'] = (view) => {
      if (!view) return !edit || edit(messages, index)
      const start = view.indexOf(assistant)
      if (start < 0) return false
      const receipt = view[start + index + 1]
      return (
        receipt?.role === 'tool' &&
        receipt.id === message.id &&
        (!edit || edit(view.slice(start, start + index + 2), index)) &&
        (receipt.content === output || receipt.content.startsWith(output + '\n'))
      )
    }
    for (const file of group?.files ?? [read!]) reads.push({ ...file, output, message, intact })
  }
  return reads
}

interface Block {
  messages: readonly Message[]
  reads?: readonly Retained[]
}

// Match the workspace's relative spelling without conflating case or granting a version.
const relative = (path: string) => posix.normalize(path.replaceAll('\\', '/'))

// Exact edits carry both sides of the change. Whole rewrites still need the old rows.
export function supersededSources(edits: readonly ToolCall[], results: readonly Outcome[]) {
  const paths = new Map<string, boolean>()
  for (const [index, call] of edits.entries()) {
    const result = results[index]
    if (!result?.ok || result.access !== 'write' || result.transformed) return
    const check = inlineChecks.get(result)
    if (
      check !== undefined &&
      (!check || check.transformed || !transientReads.get(check)?.verified)
    )
      return
    const args = toolArgs(call)
    if (call.name !== 'edit' || typeof args?.path !== 'string') return
    const path = relative(args.path)
    const exact = !args.whole && (typeof args.old === 'string' || Array.isArray(args.edits))
    paths.set(path, exact && !paths.has(path))
  }
  function covered(message: Message) {
    const source = sources.get(message)
    return (
      source &&
      source.content === message.content &&
      source.paths.every((path) => paths.get(relative(path)))
    )
  }
  return (messages: Message[], boundary: boolean, finishing: boolean) => {
    const [reply, ...receipts] = messages
    if (reply?.role !== 'assistant') return
    if (boundary) {
      // Retire a saved body only after a confirmed exact edit of that same file.
      const compact = projectWrite(reply, receipts[0]?.content, ({ path }) =>
        paths.get(relative(path)) ? '[Original content omitted after edit]' : undefined,
      )
      if (!compact) return
      messages[0] = compact.message
      return 'trim'
    }
    if (finishing && !reply.content && !reply.reasoning && receipts.every(covered)) return 'drop'
    // Surviving receipts reference this array. Earlier snapshots own their copies.
    let trimmed = false
    for (const [index, message] of receipts.entries()) {
      if (message.content.length < minSharedOutput || !covered(message)) continue
      messages[index + 1] = { ...message, content: '[Old source superseded by edit]' }
      trimmed = true
    }
    return trimmed ? 'trim' : undefined
  }
}

// An insertion or deletion can shift the entire unchanged tail. Compare
// numbered rows without their prefixes, leaving row zero (the header) alone.
function shiftedTail(old: string[], lines: string[]) {
  const offset = lines.length - old.length
  if (!offset) return
  const body = (line: string) => line.slice(line.indexOf(':') + 1)
  let start = old.length
  let saved = 0
  for (let i = start - 1; i > 0 && i + offset > 0; i--) {
    const row = old[i]!
    if (body(row) !== body(lines[i + offset]!)) break
    if (row !== lines[i]) saved += row.length + 1
    start = i
  }
  if (!saved) return
  const range = `, except ${start}-${old.length - 1} match ${start + offset}-${lines.length - 1}`
  return saved > range.length ? { start, range } : undefined
}

// Keep the original header and every differing numbered line. Always refer
// directly to the latest complete version within this user turn, never a delta.
export function olderReads(blocks: readonly Block[]) {
  if (blocks.length < 2) return
  const latest = new Map<string, Retained>()
  const pairs = new Map<Retained, Retained>()
  const changes = new Map<Message, Message>()
  const pages: Retained[] = []
  for (let i = blocks.length - 1; i >= -1; i--) {
    const block = blocks[i]
    if (!block || block.messages[0]?.role === 'user') {
      for (const page of pages) {
        const full = latest.get(page.file)
        if (full?.version === page.version) pairs.set(page, full)
      }
      pages.length = 0
      latest.clear()
      continue
    }
    // Only full reads replace a write. A page can keep the script summary
    // already seen with the screenshots, never suppress the write entirely.
    const [reply, receipt] = block.messages
    if ((latest.size || pages.length) && reply?.role === 'assistant' && receipt?.role === 'tool') {
      const compact = projectWrite(reply, receipt.content, ({ file, version, reviewed }) => {
        const read = latest.get(file)
        if (
          !read &&
          reviewed &&
          pages.some(
            (p) => p.file === file && p.version === version && p.message.content === p.output,
          )
        )
          return reviewed
        if (!read || read.edit || read.version !== version || read.message.content !== read.output)
          return
        return '[Saved content omitted after full read]'
      })
      if (compact) changes.set(reply, compact.message)
    }
    if (!block.reads?.length) continue
    for (const previous of block.reads) {
      // A grouped search owns several files. Never replace it with one member.
      if ((sources.get(previous.message)?.paths.length ?? 0) > 1) continue
      const current = latest.get(previous.file)
      if (previous.start) pages.push(previous)
      else if (current && !previous.edit && previous.output.length >= minSharedOutput)
        pairs.set(previous, current)
    }
    // Leave all reads in the most recent batch intact.
    for (let j = block.reads.length - 1; j >= 0; j--) {
      const read = block.reads[j]!
      if (!read.start && !latest.has(read.file)) latest.set(read.file, read)
    }
  }
  if (!pairs.size) return changes.size ? changes : undefined
  // Repeated outputs belong to the exact-reference mechanism. Require both
  // original messages to still carry their own complete, unmodified bytes.
  const unique = new Map<string, Message | undefined>()
  for (const block of blocks) {
    for (const m of block.messages)
      if (m.role === 'tool') unique.set(m.content, unique.has(m.content) ? undefined : m)
  }
  for (const [previous, current] of pairs) {
    if (
      unique.get(previous.output) !== previous.message ||
      unique.get(current.output) !== current.message ||
      !current.intact()
    )
      continue
    const old = sources.get(previous.message)?.files
      ? previous.output.split('\n')
      : previous.lines()
    const lines = current.lines()
    const offset = (previous.start ?? 1) - 1
    const tail = previous.start ? undefined : shiftedTail(old, lines)
    const kept = old.filter(
      (line, n) => !n || ((!tail || n < tail.start) && line !== lines[n + offset]),
    )
    const target = sources.get(current.message)?.files
      ? 'search result'
      : (current.edit ? 'edit.new ' : '') + current.version
    const label = `[Omitted lines match ${target} by line number${tail?.range ?? ''}]`
    kept.splice(1, 0, label)
    const text = kept.join('\n')
    // Replacing whole lines with one ASCII label saves at least as many JSON bytes.
    if (previous.output.length - text.length >= minSharedOutput / 2) {
      const message = { ...previous.message, content: text }
      references.set(message, { label, intact: current.intact })
      changes.set(previous.message, message)
    }
  }
  return changes
}
