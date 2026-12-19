import type { Context } from 'cordis'
import type { ToolCall, ToolSpec } from '../contracts.ts'
import type { Plugin } from '../core/index.ts'
import { commandSchema } from './command.ts'
import type { Strategy } from './evolution.ts'

export interface CheckResult {
  command: string
  passes: number
  failures: number
  green: boolean
}

declare module 'cordis' {
  interface Context {
    lessons: { top(): string[]; list(): CheckResult[]; reset(): void }
    learningProject: number
  }
}

// Project 1 owns the original, unscoped tables. Other projects sharing this
// SQLite file use isolated tables. Only a validated integer enters SQL.
export function learningTable(ctx: Context, table: 'checks' | 'evolution') {
  const id = ctx.get('learningProject') ?? 1
  if (!Number.isSafeInteger(id) || id < 1) throw Error('Invalid learning project')
  return id === 1 ? table : table + '_' + id
}

// Only a closed vocabulary can cross tasks. Never persist arbitrary argv or command output.
const checks =
  /^(?:(?:npm|pnpm|yarn|bun) (?:run )?(?:test|lint|build|check|typecheck|verify)|node --test|tsc --noEmit|cargo (?:test|check|clippy)|go test \.\/\.\.\.|pytest|python -m pytest|dotnet test|make (?:test|check))$/

export function knownCheck(argv: readonly string[]) {
  if (argv.some((arg) => /\s/.test(arg))) return
  const command = argv.join(' ')
  return checks.test(command) ? command : undefined
}

export function commandArgs(raw: string): string[] | undefined {
  try {
    const parsed = commandSchema.safeParse(JSON.parse(raw))
    return parsed.success ? [parsed.data.program, ...parsed.data.args] : undefined
  } catch {
    return
  }
}

export function observeChecks(
  ctx: Context,
  record: (ok: boolean, name: string, signal?: AbortSignal, verified?: boolean) => void,
) {
  function result(ok: boolean, argv: readonly string[], signal?: AbortSignal, executed = true) {
    if (!executed || signal?.aborted) return
    const name = knownCheck(argv)
    if (name) record(ok, name, signal, true)
  }
  ctx.on('verification/end', result)
  ctx.on('command/end', (ok, argv, signal) => result(ok, argv, signal))
  // The built-in runner emits only after a child exits. Custom run tools can
  // supply evidence through tool/end, which also fires on pre-dispatch denials.
  const awaiting = new WeakSet<ToolCall>()
  ctx.on('tool/start', (call) => {
    if (call.name === 'run') awaiting.add(call)
  })
  ctx.on('tool/dispatch', (call) => {
    awaiting.delete(call)
  })
  ctx.on('tool/end', (call, outcome, signal) => {
    if (call.name !== 'run' || awaiting.delete(call) || ctx.get('commandPolicy')) return
    const argv = commandArgs(call.arguments)
    const name = argv && knownCheck(argv)
    if (name && !signal?.aborted) record(outcome.ok, name, signal, false)
  })
}

// The first occurrence fixes order, the last execution fixes the outcome.
// A sealed signal ignores delayed events. Reset invalidates in-flight traces.
export function observeTasks<T>(
  ctx: Context,
  sample: (name: string, ok: boolean, signal?: AbortSignal, verified?: boolean) => T,
  finish: (trace: ReadonlyMap<string, T>, success: boolean, signal?: AbortSignal) => void,
  standalone = false,
) {
  let generation = 0
  type Task = { generation: number; trace: Map<string, T> }
  const tasks = new WeakMap<AbortSignal, Task | null>()
  function start(signal: AbortSignal) {
    const task = { generation, trace: new Map<string, T>() }
    tasks.set(signal, task)
    return task
  }
  ctx.on('agent/open', (signal) => {
    if (!tasks.has(signal)) start(signal)
  })
  observeChecks(ctx, (ok, name, signal, verified) => {
    const task = signal && tasks.get(signal)
    if (task === null) return
    // SDK commands outside an agent turn have no finish event. Individual
    // checks can be recorded immediately, but cannot confirm a strategy.
    try {
      if (!task && standalone) return finish(new Map([[name, sample(name, ok)]]), ok)
      if (!signal) return
      const current = task ?? start(signal)
      if (current.generation === generation)
        current.trace.set(name, sample(name, ok, signal, verified))
    } catch (error) {
      task?.trace.delete(name)
      ctx.logger.warn('Could not observe project check', error)
    }
  })
  ctx.on('agent/finish', (signal, success) => {
    const task = tasks.get(signal)
    tasks.set(signal, null)
    if (task?.generation === generation && !signal.aborted && task.trace.size)
      finish(task.trace, success, signal)
  })
  return () => {
    generation++
  }
}

type Filter = (name: string) => boolean

function permitted(ctx: Context): Filter {
  const policy = ctx.get('commandPolicy')
  return (name) => policy?.allows(name.split(' ')) ?? true
}

// Choose one previously confirmed routine for this invocation. A read-only
// client or a different verifier must not change the project-wide rollback order.
export function preferredStrategy(
  ctx: Context,
  tools: readonly ToolSpec[],
  entries: readonly Strategy[],
  lessons?: readonly CheckResult[],
) {
  const available = new Set(tools.map((t) => t.name))
  if (!available.has('run') || !entries.length) return
  const allow = permitted(ctx)
  lessons ??= ctx.get('lessons')?.list()
  let fallback
  for (const status of ['active', 'standby']) {
    const item = entries.find((s) => s.status === status)
    if (!item) continue
    const { checks, repair } = item
    if (repair && (!available.has(repair.inspect) || !available.has(repair.change))) continue
    if (
      !checks.every(allow) ||
      (lessons &&
        !checks.every((name) =>
          lessons.some((row) => row.command === name && row.green && row.passes > 0),
        ))
    )
      continue
    if (
      repair &&
      ctx.get('commandPolicy') &&
      ctx.bail('verification/matches', checks[0]!.split(' '))
    )
      return { item, automatic: true }
    fallback ??= { item, automatic: false }
  }
  return fallback
}

export function suggestChecks(
  ctx: Context,
  notes: string[],
  tools: readonly ToolSpec[],
  rank?: (allow: Filter) => string[],
) {
  if (!tools.some((tool) => tool.name === 'run')) return
  const selected = preferredStrategy(ctx, tools, ctx.get('evolution')?.list() ?? [])
  if (!selected) {
    const commands = rank?.(permitted(ctx))
    if (commands?.length) notes.push('Previous checks passed with ' + commands.join(', ') + '.')
    return
  }
  const {
    item: { repair, checks },
    automatic,
  } = selected
  if (!repair) notes.push('Consider verifying with ' + checks.join(' then ') + '.')
  else {
    const check = checks[0]!
    const start = automatic
      ? `Run the project check ${check} directly if a baseline is needed. If it`
      : `If ${check}`
    const finish = automatic
      ? '. After edits, only an explicit automatic "Verification passed" confirms this check. Do not rerun it manually unless files change again or the user asks.'
      : ' and recheck.'
    notes.push(
      `${start} fails, past repairs used ${repair.inspect} to investigate, then ${repair.change}${finish} Only make requested changes.`,
    )
  }
}

export const learning: Plugin = {
  name: 'learning',
  inject: ['db'],
  apply(ctx) {
    const table = learningTable(ctx, 'checks')
    ctx.db.exec(`CREATE TABLE IF NOT EXISTS ${table}(
    command TEXT PRIMARY KEY, passes INTEGER NOT NULL, failures INTEGER NOT NULL, green INTEGER NOT NULL
  ) STRICT`)
    // A pass records the failure count it saw. If another session has since
    // recorded a failure, count this vote without making the stale check green.
    const seen = ctx.db.prepare(`SELECT failures FROM ${table} WHERE command=?`)
    const save = ctx.db.prepare(`WITH votes AS (SELECT key AS name,value AS seen FROM json_each(?))
    INSERT INTO ${table}(command,passes,failures,green)
    SELECT name,seen IS NOT NULL,seen IS NULL,seen IS NOT NULL FROM votes WHERE true
    ON CONFLICT(command) DO UPDATE SET passes=passes+excluded.passes,
    failures=failures+excluded.failures,
    green=CASE WHEN excluded.green=0 THEN 0
      WHEN failures=(SELECT seen FROM votes WHERE name=${table}.command) THEN 1 ELSE green END`)
    const best = ctx.db
      .prepare(`SELECT command FROM ${table} WHERE green=1 AND passes>0 AND failures>=0
    ORDER BY (passes+1.0)/(passes+failures+2) DESC, command`)
    const results = ctx.db.prepare(
      `SELECT * FROM ${table} WHERE passes>=0 AND failures>=0 AND passes+failures BETWEEN 1 AND 9007199254740991 AND green IN (0,1) ORDER BY command`,
    )
    function top(allow: Filter = () => true) {
      const names: string[] = []
      for (const row of best.iterate()) {
        const name = String(row.command)
        if (checks.test(name) && allow(name)) names.push(name)
        if (names.length === 3) break
      }
      return names
    }
    const discardPending = observeTasks(
      ctx,
      (command, ok) => (ok ? Number(seen.get(command)?.failures ?? 0) : null),
      (trace, success) => {
        // An abandoned task is not positive evidence. Still suppress any
        // independently observed regression. Commit the entire task together.
        const completed = [...trace].filter(([, seen]) => success || seen === null)
        if (!completed.length) return
        try {
          save.run(JSON.stringify(Object.fromEntries(completed)))
        } catch (error) {
          ctx.logger.warn('Could not record project check', error)
        }
      },
      true,
    )
    ctx.provide('lessons', {
      top,
      list() {
        const rows: CheckResult[] = []
        for (const row of results.iterate()) {
          const command = String(row.command)
          if (checks.test(command))
            rows.push({
              command,
              passes: Number(row.passes),
              failures: Number(row.failures),
              green: !!row.green,
            })
        }
        return rows
      },
      reset() {
        ctx.db.exec('DELETE FROM ' + table)
        discardPending()
      },
    })
    ctx.on('prompt/extend', (notes, tools) => suggestChecks(ctx, notes, tools, top))
  },
}
