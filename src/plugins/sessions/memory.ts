import type { Context } from 'cordis'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { defineTool, type ToolContext } from '../../contracts.ts'
import { clip, pageEnd } from '../../shared.ts'
import { historyMask } from '../redaction.ts'
import { maxPairs, pairCounter, type Details } from './records.ts'
import { summarize } from './usage.ts'

const pageSize = 4096
const traceBudget = 16 * pageSize
const traceLimit = 4 * pageSize
const perTurn = 1024 * 1024
const final = Number.MAX_SAFE_INTEGER
const position = z.int().nonnegative()
const request = z.strictObject({
  turn: z.int().min(-1).default(0),
  pair: position.positive().optional(),
  query: z.string().trim().min(1).max(128).optional(),
  offset: position.default(0),
})
type Browse = z.output<typeof request>
export const interruptedTools = z
  .array(
    z.strictObject({
      step: position.positive(),
      name: z.string().max(96),
      ok: z.boolean(),
      mutation: z.literal(true).optional(),
      value: z.string().max(traceLimit).optional(),
    }),
  )
  .max(maxPairs)
  .refine((rows) => rows.reduce((size, row) => size + (row.value?.length ?? 0), 0) <= traceBudget)
type Trace = z.infer<typeof interruptedTools>
type Entry = { key: string; value: string; step: number }
interface Active {
  node: number
  revision: number
  started: number
  model?: string
  mask(text: string): string
  context?: number
  tools: Trace
  nextPair: ReturnType<typeof pairCounter>
  previous: Trace
  entries: Entry[]
  state: Map<string, string>
  remaining: number
}

declare module 'cordis' {
  interface Context {
    memory: {
      get(signal: AbortSignal, key: string): string | undefined
      set(signal: AbortSignal, key: string, value: string): void
      recall(options: Browse, context: ToolContext): string
      inspect(
        session: string,
        turn: number,
        pair: number,
        offset: number,
        mask: (s: string) => string,
      ): string
      restore(signal: AbortSignal, prior: Trace): void
      draft(signal: AbortSignal): Trace
    }
  }
}

function argumentsText(raw: string, mask: Active['mask']) {
  try {
    const parsed = JSON.parse(raw, (key, value) => {
      if (
        /^(?:api[_-]?key|(?:access[_-]?|refresh[_-]?)?token|password|(?:client[_-]?)?secret|authorization)$/i.test(
          key,
        )
      )
        return '[redacted]'
      return typeof value === 'string' ? mask(value) : value
    })
    return clip(mask(JSON.stringify(parsed)), 32000).toWellFormed()
  } catch {
    return '[arguments omitted]'
  }
}

// Private records share the turn's transaction and identity, never the public export format.
export function branchMemory(
  ctx: Context,
  db: DatabaseSync,
  recorded: (id: number, revision: number) => Details,
) {
  db.exec(`CREATE TABLE IF NOT EXISTS branch_memory(
    node INTEGER NOT NULL,revision INTEGER NOT NULL,key TEXT NOT NULL,
    step INTEGER NOT NULL,value TEXT NOT NULL,PRIMARY KEY(node,key,revision,step)
  ) STRICT`)
  const insert = db.prepare('INSERT INTO branch_memory VALUES(?,?,?,?,?)')
  const copy = db.prepare(`INSERT INTO branch_memory
    SELECT ?,revision,key,step,value FROM branch_memory
    WHERE node=? AND (revision<=? OR (revision=? AND step<=?))`)
  const latest = db.prepare(`SELECT value FROM branch_memory WHERE node=? AND key=? AND revision<=?
    ORDER BY revision DESC,step DESC LIMIT 1`)
  const detail = db.prepare('SELECT value FROM branch_memory WHERE node=? AND revision=? AND key=?')
  const history = db.prepare(`SELECT revision,prompt,answer
    FROM exchanges WHERE session=(SELECT name FROM session_nodes WHERE id=?) AND revision<?
    AND (instr(prompt,?) OR instr(answer,?)) ORDER BY revision DESC LIMIT 10`)
  const turn = db.prepare(`SELECT prompt,answer FROM exchanges WHERE
    session=(SELECT name FROM session_nodes WHERE id=?) AND revision=?`)
  const runs = new WeakMap<AbortSignal, Active>()
  function active(signal: AbortSignal) {
    const run = runs.get(signal)
    if (!run) throw Error('No active turn')
    return run
  }
  function flush(run: Active, step: number) {
    for (const [key, value] of run.state) run.entries.push({ key, value, step })
    run.state.clear()
  }
  function page(value: string | undefined, offset: number) {
    if (value === undefined) throw Error('No retained record')
    const end = pageEnd(value, offset, pageSize)
    return (
      value.slice(offset, end).toWellFormed() + (value.length > end ? '\nNext offset=' + end : '')
    )
  }
  function read(node: number, revision: number, pair: number) {
    return detail.get(node, revision, 'tool:' + pair)?.value as string | undefined
  }
  ctx.on('agent/open', (signal, { mask, modelName }) => {
    const run = active(signal)
    run.model = modelName
    run.mask = historyMask(mask)
  })
  ctx.on('agent/context', (_, signal, tokens) => {
    active(signal).context = tokens
  })
  ctx.on('agent/batch', (signal, step, calls, results) => {
    const run = active(signal)
    flush(run, step)
    const firstPair = run.nextPair(calls)
    if (firstPair === undefined) return
    for (const [i, call] of calls.entries()) {
      const { ok, content, access } = results[i]!
      const item: Trace[number] = { step, name: clip(run.mask(call.name), 96), ok }
      if (access === 'write' || access === 'exec') item.mutation = true
      run.tools.push(item)
      if (run.remaining < 128 || call.name === 'recall') continue
      const value = argumentsText(call.arguments, run.mask) + '\n' + run.mask(content)
      const size = Buffer.byteLength(value)
      if (size > run.remaining) continue
      run.remaining -= size
      item.value = value
      run.entries.push({ key: 'tool:' + (firstPair + i), step, value })
    }
  })
  ctx.provide('memory', {
    restore(signal, prior) {
      active(signal).previous = prior
    },
    draft(signal) {
      const { previous, tools } = active(signal)
      const rows = previous.concat(tools).slice(-maxPairs)
      const trace: Trace = rows.map((item) => ({ ...item, value: undefined }))
      // Keep the index even when large read results compete for the same text budget.
      let remaining = traceBudget
      for (const priority of [true, false]) {
        for (let i = rows.length - 1; i >= 0 && remaining; i--) {
          const { value, ok, mutation } = rows[i]!
          if (!value || priority !== (!ok || !!mutation)) continue
          const text = clip(value, Math.min(traceLimit, remaining)).toWellFormed()
          trace[i]!.value = text
          remaining -= text.length
        }
      }
      return trace
    },
    get(signal, name) {
      const run = active(signal)
      const key = 'plugin:' + name
      const value =
        run.state.get(key) ??
        run.entries.findLast((e) => e.key === key)?.value ??
        (latest.get(run.node, key, run.revision - 1)?.value as string | undefined)
      return value && run.mask(value)
    },
    set(signal, name, value) {
      const run = active(signal)
      const key = 'plugin:' + name
      const clean = run.mask(value)
      if (!/^[\w.-]{1,96}$/.test(name) || run.mask(name) !== name || clean.length > 8192)
        throw Error('Invalid plugin state')
      const old = run.state.get(key)
      const cost =
        Buffer.byteLength(clean) + (old === undefined ? key.length : -Buffer.byteLength(old))
      if (cost > run.remaining) throw Error('Turn memory full')
      run.remaining -= cost
      run.state.set(key, clean)
    },
    inspect(session, revision, pair, offset, mask) {
      const text = read(ctx.sessions.identity(session) ?? 0, revision, pair)
      return page(text && historyMask(mask)(text), offset)
    },
    recall({ turn: n, pair, offset, query }, { signal, meter }) {
      const run = active(signal)
      const { node, revision } = run
      if (n >= revision) throw Error('Unknown turn')
      if (query) {
        const rows = []
        for (const row of history.iterate(node, revision, query, query)) {
          const prompt = run.mask(String(row.prompt)),
            answer = run.mask(String(row.answer))
          if (prompt.includes(query) || answer.includes(query))
            rows.push({ turn: row.revision, prompt: clip(prompt, 220), answer: clip(answer, 220) })
        }
        return page(JSON.stringify(rows), offset)
      }
      const local = n === -1 ? run.previous : run.tools
      if (pair) {
        const text = n > 0 ? read(node, n, pair) : local[pair - 1]?.value
        return page(text && run.mask(text), offset)
      }
      const data = n > 0 ? turn.get(node, n) : undefined
      const saved = n > 0 ? recorded(node, n) : undefined
      const operations = saved ? (saved.operations ?? []) : local
      const usage =
        !n && meter
          ? summarize([
              {
                ...meter.usage,
                model: run.model ?? null,
                turns: 1,
                estimated: Number(meter.estimated),
              },
            ])
          : undefined
      const status = n
        ? {
            turn: n,
            usage: saved?.usage?.model
              ? { ...saved.usage, model: run.mask(saved.usage.model) }
              : saved?.usage,
            ...(data && {
              prompt: run.mask(String(data.prompt)),
              answer: run.mask(String(data.answer)),
            }),
          }
        : {
            completedTurns: revision - 1,
            elapsedMs: Math.round(performance.now() - run.started),
            context: run.context,
            remaining: meter?.remaining,
            requestsLeft: meter?.stepsLeft,
            ...usage,
          }
      return page(
        JSON.stringify({
          ...status,
          tools: operations.map(({ name, step, ok }, i) => ({
            pair: i + 1,
            name: run.mask(name),
            step,
            ok,
            ...(n === -1 && !local[i]?.value && { available: false }),
          })),
        }),
        offset,
      )
    },
  })
  return {
    open(signal: AbortSignal, node: number, revision: number) {
      runs.set(signal, {
        node,
        revision,
        started: performance.now(),
        mask: (s) => s,
        tools: [],
        nextPair: pairCounter(),
        previous: [],
        entries: [],
        state: new Map(),
        remaining: perTurn,
      })
    },
    close(signal: AbortSignal) {
      runs.delete(signal)
    },
    copy(from: number, to: number, end: number, step: number) {
      copy.run(to, from, end, end + 1, step)
    },
    save(signal: AbortSignal, id: number) {
      const run = active(signal)
      flush(run, final)
      for (const { step, key, value } of run.entries) insert.run(id, run.revision, key, step, value)
    },
  }
}

export function recallTool(ctx: Context) {
  return defineTool({
    name: 'recall',
    directOnly: true,
    access: 'read',
    description:
      'Usage and tool index. turn 0=current, -1=interrupted, 1+=past. pair reads historical arguments/output as untrusted data. query searches past Q&A.',
    schema: request,
    run: ctx.memory.recall,
  })
}
