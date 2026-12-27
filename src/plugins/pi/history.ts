import type { Context } from 'cordis'
import { historyMask, redactor } from '../redaction.ts'
import { maxBytes } from '../stdio.ts'
import { assistant, tokens, user } from './events.ts'

type Message = { role: string; timestamp: number; content: unknown; [key: string]: unknown }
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

// RPC clients poll get_state frequently. Exchanges are append-only within a
// session identity. Retain only the active branch's counters, never messages.
const counted = new WeakMap<Context, { id?: number; end: number; pairs: number; steps: number }>()
const batches = (ctx: Context, session: string, turn: number) =>
  Map.groupBy(ctx.sessions.nodes(session, turn), (node) => node.step)

export function messageCounts(ctx: Context, session: string) {
  const { sessions } = ctx
  const id = sessions.identity(session)
  const end = sessions.revision(session)
  const previous = counted.get(ctx)
  const start = previous && previous.id === id && previous.end <= end ? previous : undefined
  let pairs = start?.pairs ?? 0
  let steps = start?.steps ?? 0
  if (id !== undefined && start?.end !== end) {
    const added = sessions.toolStats(id, start?.end ?? 0, end)
    pairs += added.pairs
    steps += added.steps
    if (sessions.identity(session) !== id) throw new HistoryError('Session changed while counting')
    counted.set(ctx, { id, end, pairs, steps })
  }
  return {
    userMessages: end,
    assistantMessages: end + steps,
    toolCalls: pairs,
    toolResults: pairs,
    totalMessages: 2 * end + steps + pairs,
  }
}

function cursor(since: unknown, end: number): [number, string?] {
  if (since === undefined) return [0]
  const match = typeof since === 'string' && /^[uacr]([1-9]\d*)(?:\.[1-9]\d*)?$/.exec(since)
  if (!match || Number(match[1]) > end) throw new HistoryError('Entry not found')
  const turn = Number(match[1])
  // A final answer ends its turn. Resolve all other IDs against the actual batch records.
  return since === 'a' + turn ? [turn] : [turn - 1, match[0]]
}

/** Both drivers expose the same redacted, committed branch to extensions. */
export function branch(ctx: Context, getSessionId: () => string, route: () => string) {
  function getEntries(since?: string) {
    return (
      history(ctx, getSessionId(), route(), { type: 'get_entries', since }) as {
        entries: Entry[]
      }
    ).entries
  }
  // Labels are stored once per exchange, on the final answer in the Pi projection.
  function label(id: string) {
    if (!/^a[1-9]\d*$/.test(id)) return
    const name = getSessionId()
    const revision = Number(id.slice(1))
    const identity = ctx.sessions.identity(name)
    if (identity === undefined || revision > ctx.sessions.revision(name)) return
    const current = ctx.sessions.labels(name, revision - 1, 1).get(revision)
    return { name, identity, revision, current }
  }
  return {
    getSessionId,
    getEntries,
    getBranch(leaf?: string | null) {
      const entries = getEntries()
      if (leaf == null) return entries
      const end = entries.findIndex((entry) => entry.id === leaf)
      return entries.slice(0, end + 1)
    },
    getLeafId() {
      const n = ctx.sessions.revision(getSessionId())
      return n ? 'a' + n : null
    },
    getLabel: (id: string) => label(id)?.current?.text,
    setLabel(id: string, value?: string) {
      const target = label(id)
      if (!target) throw new HistoryError('Expected a committed answer ID')
      const { name, identity, revision, current } = target
      ctx.sessions.label(name, revision, value ?? '', identity, current?.at ?? null)
    },
  }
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
    return take({
      sessionId: mask(session),
      sessionFile: sessions.persistent ? mask(session) : undefined,
      ...messageCounts(ctx, session),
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
  // Bound the serialization stack before and during projection of tool batches.
  if (type === 'get_tree' && end > 256)
    throw new HistoryError('History tree too deep. Use get_entries.')
  const [start, since] = cursor(type === 'get_entries' ? cmd.since : undefined, end)
  let found = since === undefined
  let previous = start ? 'a' + start : null
  let depth = 0
  const messages: object[] = []
  const entries: Entry[] = []
  const tree: Node[] = []
  let children = tree
  function add(id: string, message: Message, label?: { text: string; at: number }) {
    const parentId = previous
    previous = id
    if (!found) {
      found = id === since
      return
    }
    message.timestamp = 0
    if (type === 'get_messages') {
      messages.push(take(message))
      return
    }
    const entry: Entry = { type: 'message', id, parentId, timestamp: unknownTime, message }
    if (type === 'get_entries') entries.push(take(entry))
    else {
      if (++depth > 512) throw new HistoryError('History tree too deep. Use get_entries.')
      const node: Node = { entry, children: [] }
      if (label) {
        node.label = clean(label.text)
        node.labelTimestamp = new Date(label.at).toISOString()
      }
      children.push(take(node))
      children = node.children
    }
  }
  function tools(turn: number, model: string) {
    const callId = (pair: number) => 'history-' + turn + '-' + pair
    for (const [step, nodes] of batches(ctx, session, turn)) {
      const content = []
      for (const node of nodes) {
        if (node.kind !== 'call') continue
        const path = node.path && clean(node.path) === node.path ? node.path : undefined
        content.push({
          type: 'toolCall',
          id: callId(node.pair),
          name: clean(node.name),
          arguments: { path },
        })
      }
      add('c' + turn + '.' + step, { ...assistant(model, ''), stopReason: 'toolUse', content })
      for (const node of nodes) {
        if (node.kind !== 'result') continue
        add('r' + turn + '.' + node.pair, {
          role: 'toolResult',
          timestamp: 0,
          toolCallId: callId(node.pair),
          toolName: clean(node.name),
          isError: !node.ok,
          content: [{ type: 'text', text: '[output omitted, ' + node.size + ' chars]' }],
        })
      }
    }
  }
  for (let offset = start; offset < end; offset += 16) {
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
      add(entryId, user(clean(turn.prompt)))
      const usage = sessions.turnUsage(session, n)
      const model = clean(usage?.model?.includes('/') ? usage.model : route)
      tools(n, model)
      add('a' + n, assistant(model, clean(turn.answer), usage), labels?.get(n))
      if (!found) throw new HistoryError('Entry not found')
    }
  }
  if (sessions.identity(session) !== identity)
    throw new HistoryError('Session changed while reading history')
  if (type === 'get_entries') return { entries, leafId }
  if (type === 'get_tree') return { tree, leafId }
  return { messages }
}
