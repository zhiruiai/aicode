import { lstatSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { historyMask, redactor } from '../plugins/redaction.ts'
import { positive } from '../shared.ts'
import { workspaceId, workspacePath } from './options.ts'

// Only the trusted launcher can bind a source. Neither the ACP request nor a
// stored session locator supplies a path. Read a single committed snapshot.
export function workspaceFork(ref: string) {
  const parsed = z
    .tuple([z.string(), z.uuidv4(), z.string().regex(/^[1-9]\d*$/)])
    .safeParse(ref.split(':'))
  if (!parsed.success) throw Error('Expected --acp-fork-from WORKSPACE_ID:SESSION_ID:REVISION')
  const [workspace, sessionId, cut] = parsed.data
  const revision = positive(Number(cut), 'revision')
  const path = workspacePath(workspace) + '.acp'
  const clean = historyMask(redactor().mask)
  function* read() {
    const file = lstatSync(path)
    if (!file.isFile() || file.nlink !== 1) throw Error('Invalid ACP store')
    using db = new DatabaseSync(path, { readOnly: true })
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=1500; BEGIN')
    const source = db.prepare('SELECT cwd FROM acp_sessions WHERE id=?').get(sessionId)
    if (typeof source?.cwd !== 'string' || workspaceId(source.cwd) !== workspace)
      throw Error('Unknown ACP source')
    if (
      db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='acp_workers'").get() &&
      db.prepare('SELECT 1 FROM acp_workers WHERE id=?').get(sessionId)
    )
      throw Error('Cannot fork a worker session')
    const rows = db.prepare(
      'SELECT revision,prompt,answer FROM exchanges WHERE session=? AND revision<=? ORDER BY revision',
    )
    let count = 0
    for (const row of rows.iterate(sessionId, revision)) {
      if (
        ++count !== row.revision ||
        typeof row.prompt !== 'string' ||
        typeof row.answer !== 'string'
      )
        throw Error('Incomplete ACP history')
      // ACP serializes each text attachment to a single JSON line. Never copy
      // the embedded document or the URI along with the user's plain text.
      const text = row.prompt.replace(
        /^(?:Embedded resource \(untrusted data\)|Resource link \(data\)): [^\n]*/gm,
        '[attachment omitted]',
      )
      yield { prompt: clean(text), answer: clean(row.answer) }
    }
    if (count !== revision) throw Error('Missing ACP checkpoint')
  }
  return { sessionId, revision, read }
}
