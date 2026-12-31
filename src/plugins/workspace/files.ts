import { createHash, randomUUID } from 'node:crypto'
import { constants, type Stats } from 'node:fs'
import {
  type FileHandle,
  link,
  lstat,
  mkdir,
  open,
  realpath,
  rename,
  unlink,
} from 'node:fs/promises'
import { basename, dirname, join, relative } from 'node:path'
import { type FileApproval, type Replacement, review } from './approval.ts'

const maxBytes = 1024 * 1024
const secret =
  /^(?:\.env.*|\.git|\.aicode|\.aicode-.*\.tmp|node_modules|\.npmrc|\.netrc|id_(?:rsa|ed25519)|.*\.(?:pem|key))$/i
const device = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i

export function blocked(name: string) {
  return (
    secret.test(name) ||
    device.test(name) ||
    !name.isWellFormed() ||
    /[\p{Cc}\p{Bidi_Control}\u2028\u2029]/u.test(name) ||
    /[\\/:*?"<>|]|[. ]$/.test(name) ||
    (process.platform === 'win32' && /~\d/.test(name))
  )
}

export function components(path: string) {
  if (/^[\\/]/.test(path)) throw new Error('Expected a workspace-relative path')
  const parts = path.split(/[\\/]/).filter((part) => part && part !== '.')
  if (parts.some(blocked)) throw new Error('Protected or invalid workspace path')
  return parts
}

export async function resolvePath(root: string, path: string, signal: AbortSignal, create = false) {
  const parts = components(path)
  if (create && !parts.length) throw new Error('Protected or invalid workspace path')
  if ((await realpath(root)) !== root) throw new Error('Links are not allowed')
  let file = root
  const leaf = create ? parts.pop() : undefined
  for (const part of parts) {
    signal.throwIfAborted()
    file = join(file, part)
    if (create) {
      try {
        await mkdir(file)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      }
    }
    if ((await lstat(file)).isSymbolicLink()) throw new Error('Links are not allowed')
  }
  return leaf ? join(file, leaf) : file
}

export async function readBytes(
  file: string,
  signal: AbortSignal,
  maximum: number,
  budget?: { remaining: number },
) {
  signal.throwIfAborted()
  if (!(await lstat(file)).isFile()) throw new Error('Expected a regular file')
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const stat = await handle.stat()
    if (stat.nlink !== 1 || !stat.isFile()) throw new Error('Hard links are not allowed')
    if (stat.size > maximum) throw new Error('File exceeds ' + maximum / (1024 * 1024) + ' MiB')
    if (budget) {
      budget.remaining -= stat.size
      if (budget.remaining < 0) throw new Error('Search budget exhausted')
    }
    const bytes = await handle.readFile({ signal })
    if (bytes.length > maximum) throw Error('File grew beyond limit')
    return { bytes, stat }
  } finally {
    await handle.close()
  }
}

export async function readText(
  file: string,
  signal: AbortSignal,
  budget?: { remaining: number },
  maximum = maxBytes,
) {
  const { bytes, stat } = await readBytes(file, signal, maximum, budget)
  if (bytes.includes(0)) throw new Error('Binary file')
  const content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  return { content, stat }
}

export async function snapshot(file: string, signal: AbortSignal, maximum?: number) {
  return revisionOf(await readText(file, signal, undefined, maximum))
}

export function revisionOf(text: Awaited<ReturnType<typeof readText>>) {
  const hash = digest(text.content)
  return { ...text, hash, version: shortVersion(hash) }
}

export const identity = (s: Stats) => [s.dev, s.ino, s.mtimeMs, s.mode].join(':')
const shortVersion = (hash: string) => hash.slice(0, 16)
const digest = (content: string) => createHash('sha256').update(content).digest('hex')
export const contentVersion = (content: string) => shortVersion(digest(content))
export type Snapshot = Awaited<ReturnType<typeof snapshot>>

export interface Journal {
  begin(change: {
    root: string
    path: string
    before?: Snapshot
    target: string
    stage: string
    stat: Stats
  }): (status: 'applied' | 'cancelled' | 'pending', published?: Stats) => void
}

// Atomic replacement succeeded, but the durable intent may still be pending.
export class SnapshotCommitError extends Error {}

const publishing = new Set<string>()

function validateText(content: string) {
  if (!content.isWellFormed() || content.includes('\0') || Buffer.byteLength(content) > maxBytes)
    throw new Error('Only text files up to 1 MiB can be written')
}

async function unchanged(root: string, path: string, before: Snapshot, signal: AbortSignal) {
  const current = await snapshot(await resolvePath(root, path, signal), signal)
  if (current.hash !== before.hash || identity(current.stat) !== identity(before.stat))
    throw new Error('File changed during edit. Read again.')
}

interface Revision {
  path: string
  original: string
  content: string
  ranges: readonly Replacement[]
}

// Approve and check the entire set before publishing any one of its files.
// Each commit then repeats the version check immediately before atomic replacement.
export function workspaceEdits(root: string, journal?: Journal, approve?: FileApproval) {
  return {
    root,
    async prepare(edits: readonly Revision[], signal: AbortSignal) {
      const plans = await Promise.all(
        edits.map(async (edit) => {
          validateText(edit.content)
          const before = await snapshot(await resolvePath(root, edit.path, signal), signal)
          if (before.content !== edit.original) throw Error('Stale edit: ' + edit.path)
          return { ...edit, before }
        }),
      )
      if (approve)
        for (const { path, original, content, ranges } of plans)
          await review(approve, path, original, content, signal, ranges, true)
      await Promise.all(plans.map(({ path, before }) => unchanged(root, path, before, signal)))
      return plans.map(({ path, content, before }) => ({
        path,
        apply: () => commit(root, path, content, signal, before, journal),
      }))
    },
  }
}

function failCreate(error?: unknown): never {
  if (error !== undefined && (error as NodeJS.ErrnoException)?.code !== 'EEXIST') throw error
  throw Object.assign(
    Error(
      'File already exists. Use edit {path,old,new} or {path,whole:true,new} with a visible full file or matching version.',
    ),
    { code: 'EEXIST' },
  )
}

// No directories, staging files or snapshots. Publication still checks atomically.
export async function checkCreate(root: string, path: string, signal: AbortSignal) {
  try {
    await resolvePath(root, path, signal)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  failCreate()
}

export async function commit(
  root: string,
  path: string,
  content: string,
  signal: AbortSignal,
  before?: Snapshot,
  journal?: Journal,
  approve?: FileApproval,
  ranges?: readonly Replacement[],
) {
  signal.throwIfAborted()
  validateText(content)
  const normalized = components(path).join('/')
  if (!normalized || /[\\/]\.?$/.test(path)) throw new Error('Protected or invalid workspace path')
  if (approve) {
    if (!before) await checkCreate(root, normalized, signal)
    await review(approve, normalized, before?.content, content, signal, ranges)
  }
  signal.throwIfAborted()
  const file = await resolvePath(root, normalized, signal, !before)
  const key = process.platform === 'win32' ? file.toLowerCase() : file
  if (publishing.has(key)) throw new Error('Concurrent file change. Read again.')
  publishing.add(key)
  try {
    return await publish(root, file, content, signal, before, journal)
  } finally {
    publishing.delete(key)
  }
}

// Once exclusively reserved, finish even if the turn is cancelled. Closing the
// handle may finalize mtime, so record the verified destination, not the stage.
async function completeCreate(
  file: string,
  target: FileHandle,
  content: string,
  hash: string,
  sync: boolean,
) {
  let written: Stats
  try {
    await target.writeFile(content)
    if (sync) await target.sync()
    written = await target.stat()
  } finally {
    await target.close()
  }
  const current = await snapshot(file, AbortSignal.any([]))
  if (written.dev !== current.stat.dev || written.ino !== current.stat.ino || current.hash !== hash)
    throw new Error('File changed during creation')
  return current.stat
}

async function publish(
  root: string,
  file: string,
  content: string,
  signal: AbortSignal,
  before?: Snapshot,
  journal?: Journal,
) {
  signal.throwIfAborted()
  const path = relative(root, file)
  const hash = digest(content)
  const temp = join(dirname(file), `.aicode-${randomUUID()}.tmp`)
  const handle = await open(temp, 'wx', 0o600)
  let status: 'cancelled' | 'pending' | 'applied' = 'cancelled'
  let created: Stats | undefined
  let stage: Stats
  let finish: ReturnType<Journal['begin']> | undefined
  try {
    try {
      await handle.writeFile(content, { signal })
      if (before) await handle.chmod(before.stat.mode & 0o777)
      if (journal) await handle.sync()
    } finally {
      await handle.close()
    }
    // Capture the inode we publish, never an external replacement at the destination.
    stage = await lstat(temp)
    if (before) await unchanged(root, path, before, signal)
    signal.throwIfAborted()
    if (journal)
      finish = journal.begin({
        root,
        path,
        before,
        target: hash,
        stage: basename(temp),
        stat: stage,
      })
    signal.throwIfAborted()
    if (before) await rename(temp, file)
    else {
      // A hard link publishes the complete file without replacing an existing path.
      try {
        await link(temp, file)
      } catch (error) {
        // Some Windows document folders reject links even between two regular files.
        const code = (error as NodeJS.ErrnoException).code
        if (
          code !== 'ENOTSUP' &&
          code !== 'EOPNOTSUPP' &&
          code !== 'ENOSYS' &&
          !(process.platform === 'win32' && (code === 'EISDIR' || code === 'EPERM'))
        )
          failCreate(error)
        await resolvePath(root, path, signal, true)
        signal.throwIfAborted()
        const target = await open(file, 'wx', 0o600).catch(failCreate)
        // Never remove an unverified destination on a partial write.
        status = 'pending'
        created = await completeCreate(file, target, content, hash, !!journal)
      }
    }
    status = 'applied'
  } finally {
    let cleaned = false
    try {
      if (!before || status !== 'applied') await unlink(temp)
      cleaned = true
    } finally {
      if (!cleaned) finish?.('pending', created)
      else if (status !== 'applied') finish?.(status)
    }
  }
  try {
    finish?.('applied', created)
  } catch (cause) {
    throw new SnapshotCommitError('File published. Run --recover before undo.', { cause })
  }
  return { file, stat: created ?? stage, version: shortVersion(hash) }
}
