import { once } from 'node:events'
import type { Writable } from 'node:stream'
import { setImmediate } from 'node:timers/promises'
import type { Context } from 'cordis'
import { workerScope, type WorkerScope } from '../team.ts'
import { pageEnd } from '../../shared.ts'
import { historyMask, redactor } from '../redaction.ts'
import { recordedPath } from '../sessions/records.ts'
import { tokenUsage, toolStart, toolEnd } from './turn.ts'

// Only IDs issued by this bridge for this workspace can be attached.
// Transcripts, tool metadata and compaction stay in the shared session store.
export function history(ctx: Context, cwd: string) {
  if (!ctx.sessions.persistent) throw Error('ACP history requires a persistent session store')
  const db = ctx.db
  db.exec(`CREATE TABLE IF NOT EXISTS acp_sessions(
    id TEXT PRIMARY KEY, cwd TEXT NOT NULL, title TEXT
  ) STRICT`)
  db.exec(`CREATE TABLE IF NOT EXISTS acp_workers(
    id TEXT PRIMARY KEY, parent TEXT NOT NULL, slot INTEGER NOT NULL, scope TEXT NOT NULL,
    UNIQUE(parent,slot)
  ) STRICT`)
  const reserve = db.prepare(`INSERT INTO acp_workers(id,parent,slot,scope)
    SELECT ?,?,coalesce(max(slot),0)+1,? FROM acp_workers WHERE parent=? RETURNING slot`)
  const lookup = db.prepare('SELECT rowid FROM acp_sessions WHERE cwd=? AND id=?')
  const create = db.prepare('INSERT INTO acp_sessions(id,cwd) VALUES(?,?)')
  const rename = db.prepare('UPDATE acp_sessions SET title=? WHERE cwd=? AND id=?')
  const list = db.prepare(
    'SELECT id,title FROM acp_sessions WHERE cwd=? AND rowid<? ORDER BY rowid DESC LIMIT 65',
  )
  const { mask } = redactor()
  return {
    create(id: string) {
      create.run(id, cwd)
    },
    reserveWorker(parent: string, id: string, scope: WorkerScope) {
      return Number(reserve.get(id, parent, JSON.stringify(scope), parent)!.slot)
    },
    saveWorker(id: string, name: string, task: string, answer: string) {
      ctx.sessions.import(id, [{ prompt: task, answer }], undefined, () => {
        create.run(id, cwd)
        rename.run(name + ' · ' + task.replace(/\s+/g, ' ').slice(0, 54), cwd, id)
      })
    },
    worker(id: string) {
      const row = db.prepare('SELECT scope FROM acp_workers WHERE id=?').get(id)
      return row && workerScope.parse(JSON.parse(String(row.scope)))
    },
    workers(parent: string) {
      return db
        .prepare(
          `SELECT w.id,w.slot,s.title FROM acp_workers w
        JOIN acp_sessions s ON s.id=w.id WHERE w.parent=? AND s.cwd=? ORDER BY w.slot`,
        )
        .all(parent, cwd)
    },
    fork(source: string, target: string, revision?: number, beforeLastTurn = false) {
      const latest = ctx.sessions.revision(source)
      if ((revision !== undefined && revision > latest) || (beforeLastTurn && !latest)) return
      const register = () => {
        create.run(target, cwd)
      }
      // Empty ACP sessions have no session-store node until their first committed turn.
      if (latest)
        ctx.sessions.fork(source, target, revision, beforeLastTurn ? 'before' : undefined, register)
      else register()
      return ctx.sessions.revision(target)
    },
    has: (id: string) => !!lookup.get(cwd, id),
    rename(id: string, text: string) {
      const title = historyMask(mask)(text).replace(/\s+/g, ' ').trim()
      if (!title || title.length > 160) return
      return rename.run(title, cwd, id).changes ? { title } : undefined
    },
    list(cursor?: string | null) {
      const before = cursor == null ? Number.MAX_SAFE_INTEGER : lookup.get(cwd, cursor)?.rowid
      if (before == null) return
      const rows = list.all(cwd, before)
      const sessions = rows.slice(0, 64).map(({ id, title }) => ({
        sessionId: String(id),
        cwd,
        title: title == null ? undefined : mask(String(title)),
      }))
      return {
        sessions,
        nextCursor: rows.length > sessions.length ? sessions.at(-1)?.sessionId : undefined,
      }
    },
    async replay(
      id: string,
      signal: AbortSignal,
      output: Writable,
      update: (event: object) => void,
    ) {
      const { sessions } = ctx
      const end = sessions.revision(id)
      const send = async (event: object) => {
        signal.throwIfAborted()
        update(event)
        if (output.writableNeedDrain) await once(output, 'drain', { signal })
      }
      const replayText = async (sessionUpdate: string, raw: string) => {
        const text = mask(raw)
        for (let start = 0; start < text.length;) {
          // Keep JSON escaping well below the frame ceiling, never split a surrogate pair.
          const end = pageEnd(text, start, 65536)
          await send({ sessionUpdate, content: { type: 'text', text: text.slice(start, end) } })
          start = end
        }
      }
      for (let i = 0; i < end; i++) {
        if (i && i % 16 === 0) await setImmediate(undefined, { signal })
        const entry = sessions.range(id, i, 1)[0]
        if (!entry) throw Error('Session changed during load')
        await replayText('user_message_chunk', entry.prompt)
        for (const node of sessions.nodes(id, i + 1)) {
          const call = `history-${i}-${node.pair}`
          if (node.kind === 'call') {
            const path = node.path && recordedPath.safeParse(node.path).data
            await send(
              toolStart(call, mask(node.name), path && mask(path) === path ? path : undefined),
            )
          } else await send(toolEnd(call, !!node.ok))
        }
        await replayText('agent_message_chunk', entry.answer)
      }
      signal.throwIfAborted()
      const usage = sessions.usage(id)
      if (sessions.revision(id) !== end) throw Error('Session changed during load')
      return !usage.estimated && usage.turns === end
        ? { 'aicode/sessionUsage': tokenUsage(usage) }
        : undefined
    },
  }
}
