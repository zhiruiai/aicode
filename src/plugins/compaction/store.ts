import type { DatabaseSync } from 'node:sqlite'

export function summaries(db: DatabaseSync) {
  db.exec(
    'CREATE TABLE IF NOT EXISTS summaries(session TEXT PRIMARY KEY, revision INTEGER NOT NULL, version INTEGER NOT NULL, text TEXT NOT NULL) STRICT',
  )
  const load = db.prepare('SELECT revision, version, text FROM summaries WHERE session=?')
  // The name can be reused. Match identity, transcript and summary in one write.
  const save = db.prepare(`INSERT INTO summaries(session, revision, version, text)
    SELECT :name, :revision, :previous + 1, :text
    WHERE (SELECT max(revision) FROM exchanges WHERE session=:name)=:revision
      AND (:id IS NULL OR (SELECT id FROM session_nodes WHERE name=:name)=:id)
      AND coalesce((SELECT version FROM summaries WHERE session=:name),0)=:previous
    ON CONFLICT(session) DO UPDATE SET revision=excluded.revision, version=excluded.version, text=excluded.text`)
  const branch = db.prepare(
    'INSERT INTO summaries SELECT ?, revision, version, text FROM summaries WHERE session=? AND revision<=?',
  )
  const move = db.prepare('UPDATE summaries SET session=? WHERE session=?')
  return {
    summary(name: string) {
      const row = load.get(name)
      return (
        row && {
          revision: Number(row.revision),
          version: Number(row.version),
          text: String(row.text),
        }
      )
    },
    saveSummary(
      name: string,
      revision: number,
      previousVersion: number,
      text: string,
      id?: number,
    ) {
      if (!text.trim() || text.length > 8192 || text.includes('\0') || !text.isWellFormed())
        throw Error('Invalid summary')
      if (!save.run({ name, revision, previous: previousVersion, text, id: id ?? null }).changes)
        throw Error('Session or summary changed during compaction')
    },
    fork(source: string, target: string, revision: number) {
      branch.run(target, source, revision)
    },
    rename(from: string, to: string) {
      move.run(to, from)
    },
  }
}
