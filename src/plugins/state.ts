import { DatabaseSync } from 'node:sqlite'
import type { Plugin } from '../core/index.ts'
import { positive } from '../shared.ts'
import type { Exchange } from './context.ts'
import { historyMask, redactor } from './redaction.ts'
import { summaries } from './compaction/store.ts'
import { lineage, type Branch } from './sessions/lineage.ts'
import { journal } from './sessions/journal.ts'
import { branchMemory } from './sessions/memory.ts'
import type { SessionUsage } from './sessions/usage.ts'
import type { PiSource } from './sessions/pi.ts'
import { archiveRecord, type Archive, type Details, type ToolNode } from './sessions/records.ts'

interface Sessions {
  readonly persistent: boolean
  history(name: string): Exchange[]
  range(name: string, offset: number, limit: number): Exchange[]
  has(name: string): boolean
  identity(name: string): number | undefined
  rename(source: string, target: string): void
  tree(name: string): Branch[]
  nodes(name: string, revision: number): ToolNode[]
  recentOperations(name: string, after: number, through: number): NonNullable<Details['operations']>
  toolCounts(name: string, offset: number, limit: number): Map<number, number>
  labels(name: string, offset: number, limit: number): Map<number, { text: string; at: number }>
  label(
    name: string,
    revision: number,
    text: string,
    expectedId: number,
    expectedAt: number | null,
  ): void
  forkAt(
    source: string,
    target: string,
    revision: number,
    index: number,
    identity?: number,
  ): string | undefined
  usage(name: string): SessionUsage
  turnUsage(name: string, revision: number): Details['usage']
  updateUsage: ReturnType<typeof journal>['updateUsage']
  toolStats: ReturnType<typeof journal>['toolStats']
  summary: ReturnType<typeof summaries>['summary']
  saveSummary: ReturnType<typeof summaries>['saveSummary']
  revision(name: string): number
  export(name: string, maxBytes?: number): Exchange[]
  archive(name: string, maxBytes?: number): Archive[]
  import(name: string, turns: Iterable<Archive>, source?: PiSource, register?: () => void): void
  source(name: string): PiSource | undefined
  list(): { name: string; turns: number }[]
  latest(): string | undefined
  fork(
    source: string,
    target: string,
    revision?: number,
    mode?: 'before' | 'clone',
    register?: () => void,
  ): void
  turn<T extends { answer: string }>(
    name: string | undefined,
    prompt: string,
    invoke: (history: Exchange[], signal: AbortSignal) => Promise<T>,
    signal?: AbortSignal,
    currentPrompt?: () => string,
    record?: (result: T) => Details,
  ): Promise<T>
}

declare module 'cordis' {
  interface Context {
    sessions: Sessions
  }
}

export { database } from './database.ts'

export const sessions = sessionStore()

export function sessionStore(temporary = false, recall = false): Plugin {
  return {
    name: 'sessions',
    inject: temporary ? [] : ['db'],
    apply(ctx) {
      // A temporary table on the shared connection would shadow durable data across reloads.
      const db = temporary ? new DatabaseSync(':memory:') : ctx.db
      const shutdown = new AbortController()
      ctx.effect(() => () => {
        shutdown.abort()
        if (temporary) db.close()
      })
      db.exec(`CREATE TABLE IF NOT EXISTS exchanges(
   session TEXT NOT NULL, revision INTEGER NOT NULL,
   prompt TEXT NOT NULL, answer TEXT NOT NULL,
   PRIMARY KEY(session, revision)
  ) STRICT`)
      const branches = lineage(db)
      const notes = summaries(db)
      const records = journal(db)
      const memory = recall ? branchMemory(ctx, db, records.read) : undefined
      const last = db.prepare('SELECT max(revision) AS value FROM exchanges WHERE session=?')
      const recent = db.prepare(
        `SELECT n.id,e.revision,e.prompt,e.answer FROM session_nodes n
        LEFT JOIN exchanges e ON e.session=n.name WHERE n.name=? ORDER BY e.revision DESC LIMIT 32`,
      )
      const full = db.prepare(
        `SELECT n.id,e.revision,e.prompt,e.answer FROM session_nodes n
        JOIN exchanges e ON n.name=e.session WHERE n.name=? ORDER BY e.revision`,
      )
      const page = db.prepare(
        'SELECT prompt,answer FROM exchanges WHERE session=? AND revision>? ORDER BY revision LIMIT ?',
      )
      const append = db.prepare(
        `INSERT INTO exchanges(session,revision,prompt,answer)
        SELECT :name,:next,:prompt,:answer
        WHERE (SELECT id FROM session_nodes WHERE name=:name) IS :id
        ON CONFLICT DO NOTHING`,
      )
      const fork = db.prepare(`INSERT INTO exchanges(session,revision,prompt,answer)
        SELECT ?,revision,prompt,answer FROM exchanges WHERE session=? AND revision<=?`)
      const insert = db.prepare(
        'INSERT INTO exchanges(session,revision,prompt,answer) VALUES(?,?,?,?)',
      )
      function copy(source: string, target: string, end: number, partialStep = 0) {
        fork.run(target, source, end)
        notes.fork(source, target, end)
        const from = branches.identity(source)!
        const to = branches.identity(target)!
        records.copy(from, to, end)
        memory?.copy(from, to, end, partialStep)
      }
      const busy = new Set<string>()
      function checked(name: string) {
        shutdown.signal.throwIfAborted()
        if (!name.trim() || name.includes('\0') || !name.isWellFormed())
          throw new Error('Invalid session name')
        return name
      }
      function exchanges(rows: ReturnType<typeof recent.all>): Exchange[] {
        return rows.map((row) => ({ prompt: String(row.prompt), answer: String(row.answer) }))
      }
      function idle(name: string) {
        checked(name)
        if (busy.has(name)) throw new Error('Target session is busy')
      }
      function checkPage(offset: number, limit: number) {
        if (!Number.isSafeInteger(offset) || offset < 0 || positive(limit, 'limit') > 256)
          throw new RangeError('Invalid session page')
      }
      function read(name: string) {
        const rows = recent.all(checked(name))
        return {
          id: rows[0]?.id ?? null,
          next: Number(rows[0]?.revision ?? 0) + 1,
          history: rows[0]?.revision === null ? [] : exchanges(rows.reverse()),
        }
      }
      function transcript(name: string, maxBytes = Infinity, includeTools = false) {
        const rows: Archive[] = []
        for (const row of full.iterate(checked(name))) {
          const turn: Archive = { prompt: String(row.prompt), answer: String(row.answer) }
          if (includeTools) Object.assign(turn, records.read(Number(row.id), Number(row.revision)))
          if (maxBytes !== Infinity) {
            maxBytes -= includeTools
              ? Buffer.byteLength(JSON.stringify(turn)) + 1
              : Buffer.byteLength(turn.prompt) + Buffer.byteLength(turn.answer)
            if (maxBytes < 0) throw Error('Session exceeds export size limit')
          }
          rows.push(turn)
        }
        return rows
      }
      const service: Sessions = {
        persistent: !!db.location(),
        summary: (name) => notes.summary(checked(name)),
        saveSummary(name, revision, previousVersion, text, id) {
          idle(name)
          notes.saveSummary(name, revision, previousVersion, text, id)
        },
        history: (name) => read(name).history,
        identity: (name) => branches.identity(checked(name)),
        has: (name) => branches.identity(checked(name)) !== undefined,
        rename(source, target) {
          idle(source)
          idle(target)
          branches.transaction(() => {
            branches.rename(source, target)
            notes.rename(source, target)
          })
        },
        range(name, offset, limit) {
          checkPage(offset, limit)
          return exchanges(page.all(checked(name), offset, limit))
        },
        tree: (name) => branches.tree(checked(name)),
        nodes: (name, revision) =>
          records.nodes(branches.identity(checked(name)) ?? -1, positive(revision, 'revision')),
        recentOperations: (name, after, through) =>
          records.recentOperations(branches.identity(checked(name)) ?? -1, after, through),
        toolCounts(name, offset, limit) {
          checkPage(offset, limit)
          return records.counts(branches.identity(checked(name)) ?? -1, offset, limit)
        },
        labels(name, offset, limit) {
          checkPage(offset, limit)
          return records.labels(branches.identity(checked(name)) ?? -1, offset, limit)
        },
        label(name, revision, text, expectedId, expectedAt) {
          idle(name)
          positive(revision, 'revision')
          const value = historyMask(redactor().mask)(text.trim())
          if (
            value.length > 128 ||
            /[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/u.test(text) ||
            !text.isWellFormed()
          )
            throw Error('Expected a single-line label up to 128 characters')
          branches.transaction(() => {
            if (branches.identity(name) !== expectedId || revision > service.revision(name))
              throw Error('Session changed')
            const current = records.labels(expectedId, revision - 1, 1).get(revision)
            if ((current?.at ?? null) !== expectedAt) throw Error('Label changed. Reopen the tree.')
            records.label(expectedId, revision, value, Math.max(Date.now(), (expectedAt ?? 0) + 1))
          })
        },
        usage: (name) => records.usage(branches.identity(checked(name)) ?? -1),
        updateUsage: records.updateUsage,
        toolStats: records.toolStats,
        turnUsage: (name, revision) =>
          records.turnUsage(branches.identity(checked(name)) ?? -1, positive(revision, 'revision')),
        revision: (name) => Number(last.get(checked(name))?.value ?? 0),
        export: (name, maxBytes) => transcript(name, maxBytes),
        archive: (name, maxBytes) => transcript(name, maxBytes, true),
        source: (name) => records.source(branches.identity(checked(name)) ?? -1),
        import(name, turns, source, register) {
          idle(name)
          branches.transaction(() => {
            if (branches.identity(name) !== undefined) throw Error('Target session already exists')
            let revision = 0
            for (const turn of turns) {
              revision++
              const parsed = archiveRecord.safeParse(turn)
              if (!parsed.success) throw Error('Invalid exchange at ' + revision)
              const { prompt, answer, ...data } = parsed.data
              if (
                [prompt, answer].some(
                  (text) => !text.trim() || text.includes('\0') || !text.isWellFormed(),
                )
              )
                throw Error('Invalid exchange at ' + revision)
              insert.run(name, revision, prompt, answer)
              if (data.operations || data.usage)
                records.save(branches.identity(name)!, revision, data)
            }
            if (!revision) throw Error('Empty session')
            if (source) records.setSource(branches.identity(name)!, source)
            register?.()
          })
        },
        latest() {
          // Exchanges are append-only. Fork and import also publish new rows.
          const row = db.prepare('SELECT session FROM exchanges ORDER BY rowid DESC LIMIT 1').get()
          return row && String(row.session)
        },
        list() {
          shutdown.signal.throwIfAborted()
          return branches.list()
        },
        fork(source, target, revision, mode, register) {
          checked(source)
          idle(target)
          if (revision !== undefined) positive(revision, 'revision')
          branches.transaction(() => {
            const end = branches.branch(source, target, revision, mode)
            copy(source, target, end)
            // Publish protocol-specific identity in the same transaction as the copied history.
            register?.()
          })
        },
        forkAt(source, target, revision, index, identity) {
          checked(source)
          idle(target)
          positive(revision, 'revision')
          let draft: string | undefined
          branches.transaction(() => {
            const id = branches.identity(source)
            if (id === undefined || (identity !== undefined && identity !== id))
              throw Error('Session changed')
            const cut = records.cut(id, revision, index)
            const end = branches.branch(source, target, revision, 'before', cut.selected)
            copy(source, target, end, cut.operations.at(-1)?.step)
            const row = page.get(source, end, 1)!
            const prompt =
              String(row.prompt).slice(0, cut.promptEnd).toWellFormed() || '[图像未保留]'
            if (!cut.operations.length) {
              draft = prompt
              return
            }
            insert.run(target, revision, prompt, cut.answer)
            records.save(branches.identity(target)!, revision, { operations: cut.operations })
          })
          return draft
        },
        async turn(name, prompt, invoke, signal, currentPrompt, record) {
          const guard = signal ? AbortSignal.any([signal, shutdown.signal]) : shutdown.signal
          guard.throwIfAborted()
          if (name !== undefined) {
            if (busy.has(name)) throw new Error(`Session '${name}' is busy`)
            busy.add(name)
          }
          try {
            const current = name === undefined ? undefined : read(name)
            if (signal) memory?.open(signal, Number(current?.id ?? 0), current?.next ?? 1)
            const result = await invoke(current?.history ?? [], guard)
            guard.throwIfAborted()
            // Never silently append to a different history if another process raced us.
            if (name !== undefined && current) {
              const message = currentPrompt?.() ?? prompt
              const data =
                record &&
                archiveRecord.safeParse({
                  ...record(result),
                  prompt: message,
                  answer: result.answer,
                })
              if (data && !data.success) throw Error('Invalid session metadata')
              guard.throwIfAborted()
              branches.transaction(() => {
                if (
                  !append.run({
                    name,
                    id: current.id,
                    next: current.next,
                    prompt: message,
                    answer: result.answer,
                  }).changes
                )
                  throw new Error('Session changed during the turn. Answer was not saved.')
                const id = branches.identity(name)!
                if (data) records.save(id, current.next, data.data)
                if (signal) memory?.save(signal, id)
              })
            }
            return result
          } finally {
            if (signal) memory?.close(signal)
            if (name !== undefined) busy.delete(name)
          }
        },
      }
      ctx.provide('sessions', service)
    },
  }
}
