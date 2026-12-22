import { realpathSync } from 'node:fs'
import { lstat, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { Plugin } from '../core/index.ts'
import { commit, identity, type Journal, resolvePath, snapshot } from './workspace/files.ts'

export interface Change {
  id: number
  path: string
  kind: 'edit' | 'create'
  status: 'pending' | 'applied' | 'undoing' | 'undone' | 'cancelled'
}

interface Entry extends Omit<Change, 'kind'> {
  original: string | null
  previous: string | null
  target: string
  identity: string
  stage: string
  owner: number
}

declare module 'cordis' {
  interface Context {
    history: Journal & {
      list(limit?: number, status?: Change['status']): Change[]
      undo(expectedId?: number): Promise<string>
      recover(): Promise<string>
    }
  }
}

const active = new Set<string>()
const signal = new AbortController().signal

function missing(error: unknown) {
  if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
}

function alive(pid: number) {
  if (pid === process.pid || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

export function history(directory: string): Plugin {
  const root = realpathSync.native(directory)
  return {
    name: 'history',
    inject: ['db'],
    apply(ctx) {
      const db = ctx.db
      db.exec(`CREATE TABLE IF NOT EXISTS snapshots(
        id INTEGER PRIMARY KEY, root TEXT NOT NULL, path TEXT NOT NULL,
        original TEXT, previous TEXT, target TEXT NOT NULL, identity TEXT NOT NULL,
        stage TEXT NOT NULL, owner INTEGER NOT NULL, status TEXT NOT NULL
      ) STRICT;
      CREATE UNIQUE INDEX IF NOT EXISTS snapshot_writer ON snapshots(root)
        WHERE status IN ('pending','undoing');
      CREATE INDEX IF NOT EXISTS snapshot_stack ON snapshots(root,id)`)
      const pending = db.prepare(
        "SELECT * FROM snapshots WHERE root=? AND status IN ('pending','undoing')",
      )
      const show =
        db.prepare(`SELECT id,path,status,CASE WHEN original IS NULL THEN 'create' ELSE 'edit' END kind
        FROM snapshots WHERE root=? AND status=coalesce(?,status) ORDER BY id DESC LIMIT ?`)
      const add =
        db.prepare(`INSERT INTO snapshots(root,path,original,previous,target,identity,stage,owner,status)
        VALUES (?,?,?,?,?,?,?,?,'pending')`)
      const claim = db.prepare(`UPDATE snapshots SET status='undoing',owner=?
        WHERE id=(SELECT max(id) FROM snapshots WHERE root=? AND status='applied') AND id=coalesce(?,id) RETURNING *`)
      const status = db.prepare('UPDATE snapshots SET status=?,owner=0 WHERE id=? AND status=?')
      const discard = db.prepare("DELETE FROM snapshots WHERE id=? AND status='pending'")
      const owner = db.prepare('UPDATE snapshots SET owner=? WHERE id=? AND status=? AND owner=?')
      const relink =
        db.prepare(`UPDATE snapshots SET identity=? WHERE root=? AND path=? AND status='applied'
        AND identity=? AND target=?`)

      function available() {
        if (active.has(root) || pending.get(root))
          throw new Error('History busy or interrupted. Run --recover.')
      }

      async function restored(entry: Entry) {
        // Restoring an edit by atomic replacement changes the identity of its predecessor.
        if (entry.original !== null) {
          const file = await resolvePath(root, entry.path, signal)
          const current = await snapshot(file, signal)
          if (current.content !== entry.original) throw new Error('File changed after undo')
          relink.run(identity(current.stat), root, entry.path, entry.previous, current.hash)
        }
        status.run('undone', entry.id, 'undoing')
      }

      async function reconcile(entry: Entry) {
        const folder = await resolvePath(root, dirname(entry.path), signal)
        // A create may have stopped between publishing via link() and removing its stage.
        if (entry.status === 'pending' && /^\.aicode-[a-f0-9-]{36}\.tmp$/.test(entry.stage)) {
          const temp = join(folder, entry.stage)
          const stat = await lstat(temp).catch(missing)
          if (stat?.isFile() && identity(stat) === entry.identity) await unlink(temp)
        }
        const current = await resolvePath(root, entry.path, signal)
          .then((file) => snapshot(file, signal))
          .catch(missing)
        if (current && identity(current.stat) === entry.identity && current.hash === entry.target) {
          status.run('applied', entry.id, entry.status)
        } else if ((current?.content ?? null) === entry.original) {
          if (entry.status === 'undoing') await restored(entry)
          else status.run('cancelled', entry.id, 'pending')
        } else throw new Error('File diverged from both snapshots. Nothing overwritten.')
        return `Recovered #${entry.id} ${entry.path}`
      }

      ctx.provide('history', {
        list: (limit = -1, status) =>
          show.all(root, status ?? null, limit).map((row) => ({ ...row })) as unknown as Change[],
        begin(change) {
          if (change.root !== root) throw new Error('Mismatched workspace')
          available()
          const { before, path, target, stat, stage } = change
          const { lastInsertRowid: id } = add.run(
            root,
            path,
            before?.content ?? null,
            before ? identity(before.stat) : null,
            target,
            identity(stat),
            stage,
            process.pid,
          )
          active.add(root)
          return (result, published) => {
            active.delete(root)
            // An exclusive create has its own inode. Persist it before acknowledging
            // the snapshot so recovery can still verify a failed acknowledgement.
            if (published)
              db.prepare("UPDATE snapshots SET identity=? WHERE id=? AND status='pending'").run(
                identity(published),
                id,
              )
            if (result === 'cancelled') discard.run(id)
            else status.run(result, id, 'pending')
          }
        },
        async undo(expectedId) {
          available()
          const entry = claim.get(process.pid, root, expectedId ?? null) as unknown as
            Entry | undefined
          if (!entry && expectedId !== undefined)
            throw new Error('History changed. Refresh before undo.')
          if (!entry) return 'Nothing to undo'
          active.add(root)
          try {
            try {
              const file = await resolvePath(root, entry.path, signal)
              const current = await snapshot(file, signal)
              if (identity(current.stat) !== entry.identity || current.hash !== entry.target)
                throw new Error('File changed outside this history. Refusing undo.')
              if (entry.original === null) await unlink(file)
              else await commit(root, entry.path, entry.original, signal, current)
            } catch (error) {
              status.run('applied', entry.id, 'undoing')
              throw error
            }
            await restored(entry)
            return `Undid #${entry.id} ${entry.path}`
          } finally {
            active.delete(root)
          }
        },
        async recover() {
          const entry = pending.get(root) as unknown as Entry | undefined
          if (!entry) return 'Nothing to recover'
          if (
            active.has(root) ||
            alive(entry.owner) ||
            !owner.run(process.pid, entry.id, entry.status, entry.owner).changes
          )
            throw new Error('History busy')
          active.add(root)
          try {
            return await reconcile(entry)
          } finally {
            active.delete(root)
            owner.run(0, entry.id, entry.status, process.pid)
          }
        },
      })
    },
  }
}
