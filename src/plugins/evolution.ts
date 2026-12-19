import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { z } from 'zod'
import type { Plugin } from '../core/index.ts'
import { knownCheck, learning, learningTable, observeTasks, suggestChecks } from './learning.ts'
import { repair, repairs, sameRepair, type Trace } from './repairs.ts'

const holdouts = 2
const capacity = 32
const minimum = 2
const maximum = 4
const check = z
  .string()
  .max(64)
  .refine((name) => knownCheck(name.split(' ')) === name)
const replays = z
  .strictObject({
    passes: z.int().nonnegative(),
    failures: z.int().nonnegative(),
    tokens: z.int().nonnegative(),
    estimated: z.int().nonnegative(),
  })
  .refine((r) => r.passes + r.failures > 0 && r.estimated <= r.passes + r.failures)
const strategy = z
  .strictObject({
    checks: z
      .array(check)
      .min(1)
      .max(maximum)
      .refine((names) => new Set(names).size === names.length),
    repair: repair.optional(),
    status: z.enum(['candidate', 'active', 'standby', 'retired']),
    confirmations: z.int().min(0).max(holdouts),
    failures: z.int().nonnegative(),
    outcomes: z
      .strictObject({ passes: z.int().positive(), failures: z.int().nonnegative() })
      .optional(),
    replays: replays.optional(),
  })
  .refine((s) => (s.repair ? s.checks.length === 1 : s.checks.length >= minimum))
  .refine(
    (s) =>
      !s.outcomes ||
      (s.outcomes.passes > s.confirmations && (!s.outcomes.failures || s.status === 'retired')),
  )
  .refine(
    (s) =>
      s.status === 'retired' ||
      (s.failures === 0 &&
        (s.status === 'candidate' ? s.confirmations < holdouts : s.confirmations === holdouts)),
  )
const catalog = z.array(strategy).max(capacity)
export type Strategy = z.output<typeof strategy>

// Older databases only recorded discovery and holdouts. A shared failed check can
// retire a strategy without a full replay, so it is not a whole-sequence failure.
export function strategyOutcomes(s: Strategy) {
  return s.outcomes ?? { passes: 1 + s.confirmations, failures: 0 }
}

declare module 'cordis' {
  interface Context {
    evolution: {
      /** Snapshot of the project’s bounded verification strategy history. */
      list(): Strategy[]
      /** Retire the active suggestion and restore its predecessor if still valid. */
      rollback(expected?: readonly Strategy[]): boolean
      /** Forget evidence, including unfinished traces. */
      reset(): void
    }
  }
}

// The discovery task cannot validate its own proposal. Require two subsequent
// successful tasks with the same ordered sequence before making a suggestion.
function observe(
  entries: Strategy[],
  trace: ReadonlyMap<string, boolean>,
  passed: boolean,
  success: boolean,
  { prior, attempt, meter }: Trace,
) {
  const fix = attempt && trace.get(attempt.check) === passed ? attempt : undefined
  const checks = fix ? [fix.check] : [...trace.keys()]
  const matches = (s: Strategy) =>
    sameRepair(s.repair, fix?.repair) &&
    s.checks.length === checks.length &&
    s.checks.every((c, i) => c === checks[i])
  const match = entries.find(matches)
  // Concurrent discovery is not a holdout. Failures still invalidate shared
  // checks via retire(), regardless of when the task started.
  const previous = match && prior.find(matches)
  if (match && !previous) return
  // Whole-run cost only for exact replays of an already active strategy.
  // A failed agent can incur cost even after every check passed.
  if (match && previous?.status === 'active' && meter?.steps && checks.length === trace.size) {
    const r = match.replays
    const next = replays.safeParse({
      passes: (r?.passes ?? 0) + Number(passed && success),
      failures: (r?.failures ?? 0) + Number(!(passed && success)),
      tokens: (r?.tokens ?? 0) + meter.usage.input + meter.usage.output,
      estimated: (r?.estimated ?? 0) + Number(meter.estimated),
    })
    if (next.success) match.replays = next.data
  }
  if (passed && !success) return
  if (match && (!passed || match.status !== 'candidate')) {
    const outcomes = strategyOutcomes(match)
    outcomes[passed ? 'passes' : 'failures']++
    match.outcomes = outcomes
    return
  }
  if (!passed) return
  if (!match) {
    if (entries.length === capacity) {
      const oldest = entries.findLastIndex(
        (s) => s.status === 'candidate' || s.status === 'retired',
      )
      entries.splice(oldest, 1)
    }
    entries.unshift({
      checks,
      ...(fix && { repair: fix.repair }),
      status: 'candidate',
      confirmations: 0,
      failures: 0,
    })
    return
  }
  match.confirmations++
  if (match.confirmations < holdouts) return
  for (const item of entries) {
    if (item.status === 'standby') item.status = 'retired'
    if (item.status === 'active') item.status = 'standby'
  }
  match.status = 'active'
}

// A failed shared check invalidates the fallback too. Unrelated agent failures
// without check evidence (e.g. network failures) never retire a strategy.
function retire(entries: Strategy[], trace?: ReadonlyMap<string, boolean>) {
  const active = entries.find((s) => s.status === 'active')
  for (const item of entries) {
    if (item.status === 'retired') continue
    const reject = trace ? item.checks.some((name) => trace.get(name) === false) : item === active
    if (!reject) continue
    if (trace) item.failures++
    item.status = 'retired'
  }
  if (active?.status !== 'retired') return false
  const standby = entries.find((s) => s.status === 'standby')
  if (standby) standby.status = 'active'
  return true
}

/**
 * Learn optional repair routines or sequences of 2–4 distinct checks. Each completed
 * task supplies one ordered trace (first occurrence, final result per check).
 * Keep one active strategy and one standby. Retired proposals cannot be
 * promoted again until reset or eviction from the 32-entry project catalog.
 */
export const evolution: Plugin = {
  name: 'evolution',
  inject: ['db'],
  apply(ctx) {
    const { db } = ctx
    const table = learningTable(ctx, 'evolution')
    db.exec(
      `CREATE TABLE IF NOT EXISTS ${table}(id INTEGER PRIMARY KEY CHECK(id=1), data TEXT NOT NULL) STRICT`,
    )
    const read = db.prepare(`SELECT data FROM ${table} WHERE id=1`)
    const save = db.prepare(`INSERT OR REPLACE INTO ${table} VALUES (1, ?)`)
    function list(): Strategy[] {
      const row = read.get()
      if (!row) return []
      // Stored project state is untrusted, even when another process wrote it.
      try {
        return catalog.parse(JSON.parse(String(row.data)))
      } catch {
        return []
      }
    }
    function update<T>(change: (entries: Strategy[]) => T): T {
      db.exec('BEGIN IMMEDIATE')
      try {
        const entries = list()
        const result = change(entries)
        save.run(JSON.stringify(entries))
        db.exec('COMMIT')
        return result
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
    }
    const history = repairs(ctx, list)
    const discardPending = observeTasks(ctx, history.check, (trace, success, signal) => {
      try {
        const passed = ![...trace.values()].includes(false)
        const task = history.snapshot(signal)
        if (!task || (passed && !task.attempt && (trace.size < minimum || trace.size > maximum)))
          return
        update((entries) => {
          observe(entries, trace, passed, success, task)
          if (!passed) retire(entries, trace)
        })
      } catch (error) {
        ctx.logger.warn('Could not record verification strategy', error)
      }
    })
    ctx.provide('evolution', {
      list,
      rollback: (expected) =>
        update((entries) => {
          if (expected && JSON.stringify(entries) !== JSON.stringify(expected))
            throw Error('策略已变化，请重新确认')
          return retire(entries)
        }),
      reset() {
        db.exec('DELETE FROM ' + table)
        discardPending()
      },
    })
    ctx.on('prompt/extend', (notes, tools) => {
      if (!ctx.get('lessons')) suggestChecks(ctx, notes, tools)
    })
  },
}

/** Scope both learning plugins to a canonical project root, including when
 * embedders explicitly share one database between multiple workspaces. */
export function projectLearning(root: string): Plugin[] {
  const key = createHash('sha256').update(realpathSync.native(root)).digest('hex')
  const scope: Plugin = {
    name: 'learning-project',
    inject: ['db'],
    apply(ctx) {
      const { db } = ctx
      db.exec(
        'CREATE TABLE IF NOT EXISTS learning_projects(id INTEGER PRIMARY KEY, key TEXT UNIQUE NOT NULL) STRICT',
      )
      db.prepare('INSERT OR IGNORE INTO learning_projects(key) VALUES (?)').run(key)
      ctx.provide(
        'learningProject',
        Number(db.prepare('SELECT id FROM learning_projects WHERE key=?').get(key)?.id),
      )
    },
  }
  return [
    scope,
    ...[learning, evolution].map((plugin) => ({ ...plugin, inject: ['db', 'learningProject'] })),
  ]
}
