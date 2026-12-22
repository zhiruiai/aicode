import type { Context } from 'cordis'
import { historyMask, redactor } from '../redaction.ts'
import { maxBytes } from '../stdio.ts'
import { assistant, tokens, user } from './events.ts'

type Message = ReturnType<typeof user> | ReturnType<typeof assistant>
type Entry = {
  type: 'message'
  id: string
  parentId: string | null
  timestamp: string
  message: Message
}
type Node = { entry: Entry; children: Node[]; label?: string; labelTimestamp?: string }

// The store keeps committed exchanges, without original message timestamps.
const unknownTime = new Date(0).toISOString()
export class HistoryError extends Error {}

function cursor(since: unknown, end: number) {
  if (since === undefined) return 0
  const match = typeof since === 'string' && /^([ua])([1-9]\d*)$/.exec(since)
  if (!match || Number(match[2]) > end) throw new HistoryError('Entry not found')
  return Number(match[2]) * 2 - (match[1] === 'u' ? 1 : 0)
}

/** Each AICode branch is its own session. Project only its active path. */
export function history(
  ctx: Context,
  session: string,
  route: string,
  cmd: Record<string, unknown>,
): unknown {
  const { sessions } = ctx
  const { type } = cmd
  const { mask } = redactor()
  const clean = historyMask(mask)
  const end = sessions.revision(session)
  const identity = sessions.identity(session)
  const leafId = end ? 'a' + end : null
  // Charge each shallow item before retaining it. Include room for the RPC envelope.
  let remaining = maxBytes - 256 - Buffer.byteLength(JSON.stringify(cmd.id ?? null))
  function take<T>(item: T) {
    remaining -= Buffer.byteLength(JSON.stringify(item)) + 1
    if (remaining < 0) throw new HistoryError('History exceeds 1 MiB. Use get_entries with since.')
    return item
  }
  if (type === 'get_session_stats') {
    const usage = sessions.usage(session)
    let pairs = 0
    for (let i = 0; i < end; i += 256)
      for (const count of sessions.toolCounts(session, i, Math.min(256, end - i)).values())
        pairs += count
    return take({
      sessionId: mask(session),
      sessionFile: sessions.persistent ? mask(session) : undefined,
      userMessages: end,
      assistantMessages: end,
      toolCalls: pairs,
      toolResults: pairs,
      totalMessages: end * 2 + pairs,
      tokens: tokens(usage),
      cost: usage.costUSD ?? 0,
    })
  }
  if (type === 'get_last_assistant_text') {
    const last = end ? sessions.range(session, end - 1, 1)[0] : undefined
    return take({ text: last ? clean(last.answer) : null })
  }
  if (
    type !== 'get_messages' &&
    type !== 'get_fork_messages' &&
    type !== 'get_entries' &&
    type !== 'get_tree'
  )
    throw new HistoryError('Unsupported history command')
  // Each turn adds two nodes and two children arrays on the serialization stack.
  if (type === 'get_tree' && end > 256)
    throw new HistoryError('History tree too deep. Use get_entries.')
  const start = type === 'get_entries' ? cursor(cmd.since, end) : 0
  const messages: object[] = []
  const entries: Entry[] = []
  const tree: Node[] = []
  let children = tree
  function add(
    id: string,
    parentId: string | null,
    message: Message,
    label?: { text: string; at: number },
  ) {
    message.timestamp = 0
    if (type === 'get_messages') {
      messages.push(take(message))
      return
    }
    const entry: Entry = { type: 'message', id, parentId, timestamp: unknownTime, message }
    if (type === 'get_entries') entries.push(take(entry))
    else {
      const node: Node = { entry, children: [] }
      if (label) {
        node.label = clean(label.text)
        node.labelTimestamp = new Date(label.at).toISOString()
      }
      children.push(take(node))
      children = node.children
    }
  }
  for (let offset = Math.floor(start / 2); offset < end; offset += 16) {
    const size = Math.min(16, end - offset)
    const page = sessions.range(session, offset, size)
    if (page.length !== size) throw new HistoryError('Session changed while reading history')
    const labels = type === 'get_tree' ? sessions.labels(session, offset, size) : undefined
    for (const [i, turn] of page.entries()) {
      const n = offset + i + 1
      const entryId = 'u' + n
      if (type === 'get_fork_messages') {
        messages.push(take({ entryId, text: clean(turn.prompt) }))
        continue
      }
      if (2 * n - 1 > start) add(entryId, n === 1 ? null : 'a' + (n - 1), user(clean(turn.prompt)))
      const usage = sessions.turnUsage(session, n)
      const model = usage?.model?.includes('/') ? usage.model : route
      add('a' + n, entryId, assistant(clean(model), clean(turn.answer), usage), labels?.get(n))
    }
  }
  if (sessions.identity(session) !== identity)
    throw new HistoryError('Session changed while reading history')
  if (type === 'get_entries') return { entries, leafId }
  if (type === 'get_tree') return { tree, leafId }
  return { messages }
}
