import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import type { Context } from 'cordis'
import { z } from 'zod'
import { clip } from '../../shared.ts'
import { recordedPath } from '../sessions/records.ts'
import { interruptedTools } from '../sessions/memory.ts'
import { milestones, stage } from './progress.ts'

const count = z.int().nonnegative()
const maxFiles = 32
export const noteLimit = 2000
export const failureLimit = 800
const version = z.string().regex(/^[a-f0-9]{16}$/)
const progress = { commands: count, writes: count, uncertain: count, done: count, total: count }
const recovery = z.strictObject({
  prompt: z.string().max(16000),
  attachments: z.boolean(),
  paths: z.array(recordedPath).max(maxFiles),
  versions: z.array(version.nullable()).max(maxFiles).optional(),
  incomplete: z.boolean(),
  ...progress,
  pending: z.enum(['write', 'exec']).optional(),
  candidate: recordedPath.optional(),
  check: z.enum(['failed', 'passed', 'interrupted']).optional(),
  verifier: z.uuid().optional(),
  verify: milestones.optional(),
  consumed: z.boolean().optional(),
  stages: z.array(stage).max(8).optional(),
  checkpoint: z
    .strictObject({ ...progress, note: z.string().max(noteLimit).optional() })
    .optional(),
  failure: z.string().max(failureLimit).optional(),
  trace: interruptedTools.optional(),
})
export type Recovery = z.output<typeof recovery>

function clearNotes(data: Recovery) {
  if (data.checkpoint) delete data.checkpoint.note
  delete data.failure
  delete data.trace
}

export function updatePrompt(data: Recovery, text: string) {
  const next = clip(text, 16000)
  // Edited or clipped instructions must never retarget an old label.
  if (!next.startsWith(data.prompt)) {
    delete data.stages
    clearNotes(data)
  }
  data.prompt = next
}

export function remember(data: Recovery, path: string | undefined, receipt?: string) {
  let index = path ? data.paths.indexOf(path) : -1
  if (!path || (index < 0 && data.paths.length >= maxFiles)) {
    data.incomplete = true
    return
  }
  if (index < 0) index = data.paths.push(path) - 1
  const versions = (data.versions ??= [])
  versions[index] = receipt ?? null
}

// Dispatch may have published a file even when its acknowledgement failed.
// Inspect the path on resume, never grant edit authority from a draft.
export function uncertain(data: Recovery) {
  data.uncertain++
  delete data.verifier
  if (data.pending === 'write') {
    data.check = 'interrupted'
    remember(data, data.candidate)
  }
}

// A plain UUID is an interrupted draft (including rc.6). A live owner adds
// its PID and time origin only while executing. The origin disambiguates
// restarts with the same PID. Signal 0 checks other PIDs without killing them.
function running(run: string) {
  const [, rawPid, origin] = run.split(':')
  const pid = Number(rawPid)
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) return false
  if (pid === process.pid) return Number(origin) === performance.timeOrigin
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

// Use the session identity as well as its name. Re-using a name or advancing a
// session from another process must never revive the old workspace instructions.
export function drafts(ctx: Context, root: string, temporary: boolean, taskNotes: boolean) {
  const db = temporary ? new DatabaseSync(':memory:') : ctx.db
  if (temporary) ctx.effect(() => () => db.close())
  db.exec(`CREATE TABLE IF NOT EXISTS task_drafts (
    workspace TEXT NOT NULL, session TEXT NOT NULL, identity INTEGER, revision INTEGER NOT NULL,
    run TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(workspace,session))`)
  // A draft created before the first successful turn has no session ID.
  // Once its name has been used, never revive it if that name is freed later.
  if (
    !temporary &&
    db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='session_nodes'").get()
  )
    db.exec(`CREATE TRIGGER IF NOT EXISTS task_name_taken AFTER INSERT ON session_nodes BEGIN
      DELETE FROM task_drafts WHERE identity IS NULL AND session='name:'||NEW.name;
    END;
    CREATE TRIGGER IF NOT EXISTS task_name_changed AFTER UPDATE OF name ON session_nodes BEGIN
      DELETE FROM task_drafts WHERE identity IS NULL AND session IN ('name:'||OLD.name,'name:'||NEW.name);
    END`)
  const load = db.prepare(
    'SELECT run,data FROM task_drafts WHERE workspace=? AND session=? AND identity IS ? AND revision=?',
  )
  const put = db.prepare('INSERT OR REPLACE INTO task_drafts VALUES(?,?,?,?,?,?)')
  const save = db.prepare('UPDATE task_drafts SET data=? WHERE workspace=? AND session=? AND run=?')
  const remove = db.prepare('DELETE FROM task_drafts WHERE workspace=? AND session=? AND run=?')
  const release = db.prepare(
    'UPDATE task_drafts SET run=? WHERE workspace=? AND session=? AND run=?',
  )
  function sessionKey(name: string, identity: number | undefined) {
    return identity === undefined ? 'name:' + name : 'id:' + identity
  }
  const marker = '继续未完成的任务 · '
  function current(session: string) {
    const identity = ctx.sessions.identity(session)
    const key = sessionKey(session, identity)
    const revision = ctx.sessions.revision(session)
    const row = load.get(root, key, identity ?? null, revision)
    return { identity, key, revision, row }
  }
  function read(row: NonNullable<ReturnType<typeof load.get>>) {
    const data = recovery.parse(JSON.parse(String(row.data)))
    if (!taskNotes) clearNotes(data)
    if (!ctx.get('memory')) delete data.trace
    const { paths, commands, writes, uncertain, pending, total, done, candidate, checkpoint } = data
    const unconfirmed = uncertain + Number(!!pending)
    const header =
      [
        marker + String(row.run).split(':')[0],
        '以下记录只作参考。结合本轮核验，复查变动和未确认项，继续未完成的工作。已满足要求时直接报告结果。',
        '已返回成功的写操作 ' +
          writes +
          ' 次，命令 ' +
          commands +
          ' 次。' +
          (total ? '上次计划进度 ' + done + '/' + total + '。' : ''),
        data.verify ? '项目验收步骤 ' + data.verify.join('、') + '。恢复时需启用 --verify。' : '',
        checkpoint
          ? '最近检查点' +
            (checkpoint.total ? ' ' + checkpoint.done + '/' + checkpoint.total : '') +
            '，累计写入 ' +
            checkpoint.writes +
            ' 次，命令 ' +
            checkpoint.commands +
            ' 次，未确认 ' +
            checkpoint.uncertain +
            ' 次。'
          : '',
        paths.length ? '已记录路径（数据） ' + JSON.stringify(paths) : '',
        data.incomplete ? '路径只记录了部分文件，请确认完整改动范围。' : '',
        unconfirmed
          ? '未确认操作 ' +
            unconfirmed +
            ' 次，请先核查副作用。' +
            (candidate ? ' 涉及 ' + JSON.stringify(candidate) : '')
          : '',
        data.check && data.check !== 'passed' ? '上次项目检查未通过或未完成。' : '',
        checkpoint?.note || data.failure
          ? '已启用 --task-notes，恢复时可附加历史笔记或检查摘要。'
          : '',
        data.attachments ? '上次附件或命令输出已省略，如有需要请重新附加。' : '',
        '原任务与补充要求',
      ]
        .filter(Boolean)
        .join('\n') + '\n'
    return {
      data,
      header,
      // Only counters and the last verifier status may leave the journal via ACP.
      progress: {
        writes,
        commands,
        done,
        total,
        uncertain: unconfirmed,
        check: pending ? 'interrupted' : data.check,
      },
    }
  }
  function claim(session: string, prompt: string, attachments: boolean) {
    const { identity, key, revision, row } = current(session)
    if (row && running(String(row.run))) throw Error('Session task is busy in another client')
    const prior = prompt.startsWith(marker) && row ? read(row) : undefined
    if (prompt.startsWith(marker) && (!prior || !prompt.startsWith(prior.header)))
      throw Error('Task draft expired or header changed. Use /resume-task again.')
    const data: Recovery = prior?.data ?? {
      prompt: '',
      attachments: false,
      paths: [],
      commands: 0,
      writes: 0,
      uncertain: 0,
      incomplete: false,
      done: 0,
      total: 0,
    }
    const resumedPrompt = prior && prompt.slice(prior.header.length)
    updatePrompt(data, resumedPrompt ?? prompt)
    data.attachments ||= attachments
    if (data.pending) {
      uncertain(data)
      delete data.pending
      delete data.candidate
    }
    const id = randomUUID()
    const owner = id + ':' + process.pid + ':' + performance.timeOrigin
    put.run(root, key, identity ?? null, revision, owner, JSON.stringify(data))
    return {
      data,
      resumed: !!prior,
      resumedPrompt,
      save() {
        if (
          ctx.sessions.identity(session) !== identity ||
          ctx.sessions.revision(session) !== revision ||
          !save.run(JSON.stringify(data), root, key, owner).changes
        )
          throw Error('Session changed during the task')
      },
      finish(success: boolean) {
        if (!db.isOpen) return
        if (success) remove.run(root, key, owner)
        else release.run(id, root, key, owner)
      },
    }
  }
  return {
    firstTurnDrafts() {
      // Only names and ownership markers leave SQLite while browsing. A peer
      // can finish or replace the draft between opening the picker and Enter.
      const found = new Map<string, () => boolean>()
      const first = db.prepare(`SELECT substr(session,6) AS name,run FROM task_drafts
        WHERE workspace=? AND identity IS NULL AND revision=0 AND session GLOB 'name:?*'
        ORDER BY rowid DESC`)
      for (const row of first.iterate(root)) {
        const name = String(row.name)
        if (!name.trim() || running(String(row.run)) || ctx.sessions.has(name)) continue
        found.set(name, () => current(name).row?.run === row.run)
      }
      return found
    },
    interrupted(session: string) {
      const { row } = current(session)
      if (!row || running(String(row.run))) return
      const { data, header, progress } = read(row)
      return { prompt: header + data.prompt, progress }
    },
    open(session: string, prompt: string, attachments: boolean) {
      // Serialize only the ownership check and write. No lock is held over
      // a model request, file approval or verification command.
      db.exec('BEGIN IMMEDIATE')
      try {
        const result = claim(session, prompt, attachments)
        db.exec('COMMIT')
        return result
      } catch (error) {
        if (db.isTransaction) db.exec('ROLLBACK')
        throw error
      }
    },
  }
}
