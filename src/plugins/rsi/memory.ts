import { relative, sep } from 'node:path'
import type { Context } from 'cordis'
import { z } from 'zod'
import { checkedWrites, readSources, workspaceArgumentSpecs } from '../context-reads.ts'
import { contentVersion, resolvePath, snapshot } from '../workspace/files.ts'

interface Store {
  search(
    query: string,
    limit: number,
    signal: AbortSignal | undefined,
    type: string,
  ): Promise<{ id: number; key: string; text: string; active: boolean }[]>
  saveNote(type: string, key: string, content: string, signal: AbortSignal): Promise<number>
  enqueue(update: () => Promise<void>): void
  flush(): Promise<void>
}

const tag = 'aicodersiexp'
const status = z.enum(['candidate', 'active', 'retired'])
const action = z.enum(['read', 'search', 'code', 'edit'])
const route = z.strictObject({
  status,
  symbol: z.string().regex(/^[a-zA-Z_]\w{3,47}$/),
  path: z
    .string()
    .max(128)
    .regex(/^(?:[\w-]+\/)*[\w.-]+\.[a-z0-9]+$/i),
  version: z.string().regex(/^[a-f0-9]{16}$/),
})
const repair = z.strictObject({
  status,
  error: z.string().regex(/^TS\d{4,5}$/),
  prefer: action,
  witness: z.string().regex(/^[a-f0-9]{16}$/),
})
const record = z.union([route, repair])
type Record = z.infer<typeof record>
type Route = z.infer<typeof route>
type Repair = z.infer<typeof repair>
const contains = (text: string, symbol: string) => new RegExp('\\b' + symbol + '\\b').test(text)
const topic = (row: Record) =>
  'rsi/' + ('symbol' in row ? contentVersion(row.symbol) : row.error.toLowerCase())

interface Task {
  symbols: string[]
  routes: Map<string, Route | null>
  known: Map<string, Record>
  focus?: boolean
  errors?: readonly string[]
  attempt?: { location: string; error: string; prefer?: Repair['prefer'] }
  fixed?: Repair
}

// Records are data. Only a closed set of tool preferences can enter the RSI runtime.
export function experience(ctx: Context, root: string, mask: (s: string) => string, store: Store) {
  const tasks = new WeakMap<AbortSignal, Task>()
  async function load(signal?: AbortSignal) {
    const records = new Map<string, Record>()
    const lines: string[] = []
    for (const row of await store.search(tag, 32, signal, tag)) {
      if (!row.active) continue
      try {
        const value = record.parse(JSON.parse(row.text))
        if (row.key !== topic(value)) continue
        records.set(row.key, value)
        const label =
          'symbol' in value ? value.symbol + ' → ' + value.path : value.error + ' → ' + value.prefer
        lines.push('#' + row.id + ' ' + value.status + ' · ' + label)
      } catch {
        /* Skip malformed or truncated external state. */
      }
    }
    return { records, lines }
  }
  function update(task: Task, value: Record) {
    const key = topic(value)
    const old = task.known.get(key)
    const text = JSON.stringify(value)
    if (mask(text) !== text || JSON.stringify(old) === text) return
    task.known.set(key, value)
    const deadline = AbortSignal.timeout(600)
    store.enqueue(async () => {
      // A parallel session may already have corrected or forgotten this entry.
      const current = (await load(deadline)).records
      if (JSON.stringify(current.get(key)) !== JSON.stringify(old) || (!old && current.size >= 32))
        return
      await store.saveNote(tag, key, text, deadline)
    })
  }
  ctx.on('agent/open', (signal, { prompt, attachments, mask: hide }) => {
    if (
      attachments ||
      !ctx.tools.specs().some((t) => t.name === 'read' && workspaceArgumentSpecs.has(t.parameters))
    )
      return
    const words = mask(hide(prompt)).match(/\b[A-Za-z_]\w{3,47}\b/g) ?? []
    const symbols = [...new Set(words.filter((w) => /[a-z][A-Z]|_[a-zA-Z]/.test(w)))].slice(0, 6)
    tasks.set(signal, { symbols, routes: new Map(), known: new Map() })
  })
  ctx.on('agent/start', async (signal, _, data) => {
    const task = tasks.get(signal)
    if (!task || !data) return
    try {
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(200)])
      task.known = (await load(deadline)).records
      for (const row of task.known.values()) {
        if (!('symbol' in row) || !task.symbols.includes(row.symbol) || row.status === 'retired')
          continue
        // The old receipt is a candidate only. Recheck the exact revision in the current workspace.
        try {
          const file = await resolvePath(root, row.path, deadline)
          const now = await snapshot(file, deadline, 65536)
          if (now.version === row.version && contains(now.content, row.symbol)) {
            update(task, { ...row, status: 'active' })
            data.push('Verified project location · ' + row.symbol + ' → ' + row.path)
            task.focus = true
            break
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') continue
        }
        update(task, { ...row, status: 'retired' })
      }
    } catch {
      signal.throwIfAborted()
      // A slow lookup need not discard this turn's evidence. Updates recheck the stored row.
      ctx.logger.warn('Skipped RSI memory lookup')
    }
  })
  ctx.on('rsi/advice', (signal, step) => {
    const task = tasks.get(signal)
    if (step === 1 && task?.focus)
      return {
        prefer: 'read',
        hint: 'Read the verified location directly if relevant. Search if needed.',
      }
    const attempt = task?.attempt
    if (!attempt || attempt.prefer) return
    const row = task.known.get('rsi/' + attempt.error.toLowerCase())
    if (row && 'error' in row && row.status === 'active' && ctx.tools.has(row.prefer))
      return {
        prefer: row.prefer,
        hint: 'Previously checked repairs for ' + row.error + ' started with ' + row.prefer + '.',
      }
    return undefined
  })
  ctx.on('code/check', (errors, signal) => {
    const task = tasks.get(signal)
    if (task) task.errors = errors
  })
  ctx.on('agent/batch', (signal, _, calls, results) => {
    const task = tasks.get(signal)
    if (!task) return
    const errors = task.errors
    task.errors = undefined
    for (const result of results) {
      for (const source of readSources(result)) {
        for (const symbol of task.symbols) {
          if (!contains(source.output, symbol)) continue
          const path = relative(root, source.file).split(sep).join('/')
          const candidate = route.safeParse({
            status: 'candidate',
            symbol,
            path,
            version: source.version,
          })
          if (!candidate.success || mask(path) !== path) continue
          const prior = task.routes.get(symbol)
          task.routes.set(
            symbol,
            prior === undefined || prior?.path === path ? candidate.data : null,
          )
        }
      }
    }
    const write = results.some((r) => r.access === 'write')
    if (write) task.fixed = undefined
    if (results.some((r) => !r.ok || r.transformed || r.denied)) {
      task.attempt = undefined
      return
    }
    const attempt = task.attempt
    if (attempt && !attempt.prefer) attempt.prefer = action.safeParse(calls[0]?.name).data
    if (!write) return
    const issue = errors?.length === 1 && /^(.+:\d+):\d+ (TS\d{4,5})\b/.exec(errors[0]!)
    task.attempt = issue ? { location: issue[1]!, error: issue[2]! } : undefined
    if (!attempt?.prefer || !errors) return
    const old = task.known.get('rsi/' + attempt.error.toLowerCase())
    const same = old && 'error' in old && old.prefer === attempt.prefer ? old : undefined
    if (same && task.attempt?.error === attempt.error && task.attempt.location === attempt.location)
      update(task, { ...same, status: 'retired' })
    if (errors.length || same?.status === 'retired') return
    const receipt = results.find(
      (r) => r.access === 'write' && checkedWrites.get(r)?.content === r.content,
    )
    if (!receipt) return
    const witness = contentVersion(checkedWrites.get(receipt)!.before)
    if (same?.witness === witness || old?.status === 'active') return
    task.fixed = {
      error: attempt.error,
      prefer: attempt.prefer,
      witness,
      status: same ? 'active' : 'candidate',
    }
  })
  ctx.on('agent/steer', (signal) => {
    tasks.delete(signal)
  })
  ctx.on('agent/finish', (signal, success) => {
    const task = tasks.get(signal)
    tasks.delete(signal)
    if (!task || !success || signal.aborted) return
    if (task.fixed) update(task, task.fixed)
    for (const row of task.routes.values()) {
      if (!row) continue
      const prior = task.known.get(topic(row))
      if (!prior || prior.status === 'retired') update(task, row)
    }
    return store.flush()
  })
  return async (signal?: AbortSignal) => {
    await store.flush()
    return (await load(signal)).lines.join('\n') || '暂无可验证的自动经验。'
  }
}
