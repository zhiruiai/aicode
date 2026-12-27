import type { DatabaseSync } from 'node:sqlite'
import { summarize } from './usage.ts'
import { piSource, type PiSource } from './pi.ts'
import { nodes, type Operation, type Details } from './records.ts'

export function journal(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS tool_pairs(
    node INTEGER,revision INTEGER,position INTEGER,payload TEXT NOT NULL,
    PRIMARY KEY(node,revision,position)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS turn_usage(
    node INTEGER,revision INTEGER,model TEXT,input INTEGER NOT NULL,
    output INTEGER NOT NULL,cached INTEGER NOT NULL,estimated INTEGER NOT NULL,
    PRIMARY KEY(node,revision)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS pi_sources(
    node INTEGER PRIMARY KEY REFERENCES session_nodes(id),id TEXT NOT NULL,cwd TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS turn_labels(
    node INTEGER REFERENCES session_nodes(id),revision INTEGER,text TEXT NOT NULL,at INTEGER NOT NULL,
    PRIMARY KEY(node,revision)
  ) STRICT`)
  const source = db.prepare('SELECT id,cwd FROM pi_sources WHERE node=?')
  const copySource = db.prepare(
    'INSERT INTO pi_sources SELECT ?,id,cwd FROM pi_sources WHERE node=?',
  )
  const append = db.prepare('INSERT INTO tool_pairs VALUES(?,?,?,?)')
  const charge = db.prepare('INSERT INTO turn_usage VALUES(?,?,?,?,?,?,?)')
  const loadUsage = db.prepare('SELECT * FROM turn_usage WHERE node=? AND revision=?')
  const read = db.prepare(
    'SELECT payload FROM tool_pairs WHERE node=? AND revision=? ORDER BY position',
  )
  const recent =
    db.prepare(`SELECT payload FROM tool_pairs WHERE node=? AND revision>? AND revision<=?
    ORDER BY revision DESC,position DESC LIMIT 128`)
  const counts = db.prepare(`SELECT revision,count(*) AS count FROM tool_pairs
    WHERE node=? AND revision>? AND revision<=? GROUP BY revision`)
  const stats = db.prepare(`SELECT coalesce(sum(calls),0) AS pairs,coalesce(sum(batches),0) AS steps
    FROM (SELECT count(*) AS calls,count(DISTINCT json_extract(payload,'$.step')) AS batches
      FROM tool_pairs WHERE node=? AND revision>? AND revision<=? GROUP BY revision)`)
  const copyPairs = db.prepare(
    'INSERT INTO tool_pairs SELECT ?,revision,position,payload FROM tool_pairs WHERE node=? AND revision<=?',
  )
  const copyUsage = db.prepare(
    'INSERT INTO turn_usage SELECT ?,revision,model,input,output,cached,estimated FROM turn_usage WHERE node=? AND revision<=?',
  )
  const totals = db.prepare(
    'SELECT model,count(*) AS turns,total(input) AS input,total(output) AS output,total(cached) AS cached,max(estimated) AS estimated FROM turn_usage WHERE node=? GROUP BY model',
  )
  function pairs(id: number, revision: number): Operation[] {
    return read.all(id, revision).map((row) => JSON.parse(String(row.payload)))
  }
  function turnUsage(id: number, revision: number): Details['usage'] {
    const row = loadUsage.get(id, revision)
    if (!row) return
    return {
      input: Number(row.input),
      output: Number(row.output),
      cached: Number(row.cached),
      estimated: !!row.estimated,
      ...(row.model && { model: String(row.model) }),
    }
  }
  return {
    turnUsage,
    updateUsage(id: number, revision: number, usage: NonNullable<Details['usage']>) {
      db.prepare(
        'UPDATE turn_usage SET input=?,output=?,cached=?,estimated=? WHERE node=? AND revision=?',
      ).run(usage.input, usage.output, usage.cached, Number(usage.estimated), id, revision)
    },
    toolStats(id: number, after: number, through: number) {
      const row = stats.get(id, after, through)!
      return { pairs: Number(row.pairs), steps: Number(row.steps) }
    },
    recentOperations(id: number, after: number, through: number): Operation[] {
      return recent.all(id, after, through).map((row) => JSON.parse(String(row.payload)))
    },
    source(id: number): PiSource | undefined {
      const row = source.get(id)
      if (row) return { id: String(row.id), cwd: String(row.cwd) }
      return undefined
    },
    setSource(id: number, value: PiSource) {
      const origin = piSource.safeParse(value)
      if (!origin.success) throw Error('Invalid Pi session origin')
      db.prepare('INSERT INTO pi_sources VALUES(?,?,?)').run(id, origin.data.id, origin.data.cwd)
    },
    read(id: number, revision: number): Details {
      const data: Details = {}
      const operations = pairs(id, revision)
      if (operations.length) data.operations = operations
      const usage = turnUsage(id, revision)
      if (usage) data.usage = usage
      return data
    },
    save(id: number, revision: number, data: Details) {
      const { usage, operations } = data
      if (usage)
        charge.run(
          id,
          revision,
          usage.model ?? null,
          usage.input,
          usage.output,
          usage.cached,
          Number(usage.estimated),
        )
      if (operations)
        for (const [position, pair] of operations.entries())
          append.run(id, revision, position, JSON.stringify(pair))
    },
    nodes: (id: number, revision: number) => nodes(pairs(id, revision)),
    counts(id: number, offset: number, limit: number) {
      return new Map(
        counts
          .all(id, offset, offset + limit)
          .map((row) => [Number(row.revision), Number(row.count)]),
      )
    },
    labels(id: number, offset: number, limit: number) {
      const rows = db
        .prepare(
          'SELECT revision,text,at FROM turn_labels WHERE node=? AND revision>? AND revision<=? ORDER BY revision',
        )
        .all(id, offset, offset + limit)
      return new Map(
        rows.map((row) => [Number(row.revision), { text: String(row.text), at: Number(row.at) }]),
      )
    },
    label(id: number, revision: number, text: string, at: number) {
      if (text)
        db.prepare('INSERT OR REPLACE INTO turn_labels VALUES(?,?,?,?)').run(id, revision, text, at)
      else db.prepare('DELETE FROM turn_labels WHERE node=? AND revision=?').run(id, revision)
    },
    copy(source: number, target: number, end: number) {
      copySource.run(target, source)
      copyPairs.run(target, source, end)
      copyUsage.run(target, source, end)
      db.prepare(
        'INSERT INTO turn_labels SELECT ?,revision,text,at FROM turn_labels WHERE node=? AND revision<=?',
      ).run(target, source, end)
    },
    cut(id: number, revision: number, index: number) {
      const all = pairs(id, revision)
      const selected = nodes(all)[index]
      if (!Number.isSafeInteger(index) || !selected) throw Error('Unknown tool node')
      // A parallel batch is a single transaction. Never copy an unmatched call.
      const step = selected.kind === 'call' ? selected.step - 1 : selected.step
      const operations = all.filter((op) => op.step <= step)
      const promptEnd = all[selected.pair - 1]!.promptEnd
      const answer =
        '[历史工具步骤，未生成最终回复] ' +
        operations
          .slice(-16)
          .map((op) => op.name + (op.ok ? ' ✓' : ' ×'))
          .join(' · ')
      return { operations, promptEnd, answer, selected }
    },
    usage(id: number) {
      return summarize(totals.all(id))
    },
  }
}
