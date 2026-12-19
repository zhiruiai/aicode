import type { DatabaseSync } from 'node:sqlite'
import type { ToolNode } from './records.ts'

export interface Branch {
  name: string
  turns: number
  parent?: string
  revision?: number
  point?: Pick<ToolNode, 'step' | 'pair' | 'kind'>
}

export function lineage(db: DatabaseSync) {
  function transaction(run: () => void) {
    db.exec('BEGIN IMMEDIATE')
    try {
      run()
      db.exec('COMMIT')
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK')
      throw error
    }
  }

  // Old databases contain only exchanges. Give each session a stable identity
  // once, then also notice first turns written by older clients.
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_nodes'").get())
    transaction(() =>
      db.exec(`
      CREATE TABLE IF NOT EXISTS session_nodes(
        id INTEGER PRIMARY KEY, name TEXT UNIQUE NOT NULL,
        parent INTEGER REFERENCES session_nodes(id), revision INTEGER
      ) STRICT;
      CREATE INDEX IF NOT EXISTS branch_parent ON session_nodes(parent);
      INSERT OR IGNORE INTO session_nodes(name) SELECT DISTINCT session FROM exchanges;
      CREATE TRIGGER IF NOT EXISTS session_started AFTER INSERT ON exchanges
      WHEN NEW.revision=1 BEGIN
        INSERT OR IGNORE INTO session_nodes(name) VALUES(NEW.session);
      END;
    `),
    )

  db.exec(`CREATE TABLE IF NOT EXISTS tool_cuts(
    node INTEGER PRIMARY KEY REFERENCES session_nodes(id),
    step INTEGER NOT NULL, pair INTEGER NOT NULL, kind TEXT NOT NULL
  ) STRICT`)
  const mark = db.prepare('INSERT INTO tool_cuts VALUES(?,?,?,?)')
  const turns = 'coalesce((SELECT max(revision) FROM exchanges WHERE session=n.name),0) AS turns'
  const names = db.prepare(`SELECT n.name, ${turns} FROM session_nodes n ORDER BY n.name`)
  const find = db.prepare(`SELECT n.id, ${turns} FROM session_nodes n WHERE n.name=?`)
  const lookup = db.prepare('SELECT id FROM session_nodes WHERE name=?')
  const create = db.prepare('INSERT INTO session_nodes(name,parent,revision) VALUES(?,?,?)')
  const related = db.prepare(`
    WITH RECURSIVE ancestors(id,parent) AS (
      SELECT id,parent FROM session_nodes WHERE name=?
      UNION SELECT n.id,n.parent FROM session_nodes n JOIN ancestors a ON a.parent=n.id
    ), family(id,sort) AS (
      SELECT id,'' FROM ancestors WHERE parent IS NULL
      UNION ALL SELECT n.id,f.sort||'/'||printf('%020d',n.id)
      FROM session_nodes n JOIN family f ON f.id=n.parent
    )
    SELECT n.name, p.name AS parent,n.revision, c.step,c.pair,c.kind, ${turns}
    FROM family f JOIN session_nodes n ON n.id=f.id
    LEFT JOIN tool_cuts c ON c.node=n.id
    LEFT JOIN session_nodes p ON p.id=n.parent ORDER BY f.sort`)
  return {
    transaction,
    identity(name: string) {
      const row = lookup.get(name)
      return row && Number(row.id)
    },
    rename(source: string, target: string) {
      if (lookup.get(target)) throw Error('Target session already exists')
      if (!db.prepare('UPDATE session_nodes SET name=? WHERE name=?').run(target, source).changes)
        throw Error('Source session not found')
      db.prepare('UPDATE exchanges SET session=? WHERE session=?').run(target, source)
    },
    list: () => names.all().map((row) => ({ name: String(row.name), turns: Number(row.turns) })),
    tree(name: string): Branch[] {
      return related.all(name).map((row) => ({
        name: String(row.name),
        turns: Number(row.turns),
        ...(row.parent === null
          ? {}
          : { parent: String(row.parent), revision: Number(row.revision) }),
        ...(row.kind === null
          ? {}
          : {
              point: {
                step: Number(row.step),
                pair: Number(row.pair),
                kind: row.kind as ToolNode['kind'],
              },
            }),
      }))
    },
    branch(
      source: string,
      target: string,
      revision?: number,
      mode?: 'before' | 'clone',
      point?: ToolNode,
    ) {
      if (lookup.get(target)) throw Error('Target session already exists')
      const parent = find.get(source)
      if (!parent) throw Error('Source session not found')
      const turns = Number(parent.turns)
      const selected = revision ?? turns
      if (selected > turns || (mode === 'before' && !selected))
        throw new RangeError('Requested revision not found')
      const end = mode === 'before' ? selected - 1 : selected
      if (mode === 'clone') create.run(target, null, null)
      else {
        const child = create.run(target, Number(parent.id), point ? selected : end)
        if (point) mark.run(child.lastInsertRowid, point.step, point.pair, point.kind)
      }
      return end
    },
  }
}
