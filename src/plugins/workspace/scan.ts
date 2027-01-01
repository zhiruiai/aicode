import { lstat, opendir } from 'node:fs/promises'
import { basename, join, posix, relative, sep } from 'node:path'
import type { ToolContext } from '../../contracts.ts'
import { clip } from '../../shared.ts'
import { maxToolOutput, pagedRead, type Outcome } from '../tools.ts'
import { blocked, identity, readText, resolvePath, revisionOf } from './files.ts'
import { maxReadLines, type Scan } from './schema.ts'

// Avoid a full split for dense files. Only requested lines survive this pass.
export function numberedLines(text: string, limit: number, start = 1, search?: Scan, prefix = '') {
  const rows: string[] = []
  const fold = (s: string) => (search?.ignoreCase ? s.toLowerCase() : s)
  const { query } = search ?? {}
  const terms = query && (Array.isArray(query) ? query : [query]).map(fold)
  const context = search?.context ?? 0
  const before: string[] = []
  let after = 0
  let count = 0
  if (terms) {
    const body = fold(text)
    if (!terms.some((term) => body.includes(term))) return { rows, count }
  }
  for (let offset = 0; offset < text.length;) {
    const begin = offset
    const nl = text.indexOf('\n', offset)
    const end = nl < 0 ? text.length : nl
    offset = end + 1
    count++
    if (count < start || rows.length >= limit) continue
    let line = text.slice(begin, nl >= 0 && text[end - 1] === '\r' ? end - 1 : end)
    if (terms) {
      const haystack = fold(line)
      const match = terms.find((term) => haystack.includes(term))
      if (!match) {
        if (!context) continue
        // Keep each match and its context together when the caller slices by match count.
        const row = `${prefix}${count}- ${line.length > 200 ? line.slice(0, 200) + '…' : line}`
        if (after) {
          rows[rows.length - 1] += '\n' + row
          after--
        } else {
          if (before.length === context) before.shift()
          before.push(row)
        }
        continue
      }
      after = context
      const at = haystack.indexOf(match)
      const from = Math.max(0, at - 120)
      const to = at + match.length + 160
      line = (from ? '…' : '') + line.slice(from, to) + (to < line.length ? '…' : '')
    }
    const row = `${prefix}${count}: ${line}`
    if (before.length) {
      rows.push(before.join('\n') + '\n' + row)
      before.length = 0
    } else rows.push(row)
    if (query && rows.length === limit) break
  }
  return { rows, count }
}

export function readPage(
  context: ToolContext,
  label: string,
  text: string,
  start: number,
  limit = maxReadLines,
  excerpt?: (result: Outcome) => void,
) {
  const { rows, count } = numberedLines(text, limit, start)
  if (start > Math.max(1, count))
    throw Error(`start=${start} exceeds file length (${count} lines).`)
  const header = `${label} (${count} lines)\n`
  const sizes: number[] = []
  let size = header.length
  for (const row of rows) {
    size += row.length + (sizes.length ? 1 : 0)
    if (size > maxToolOutput) break
    sizes.push(size)
  }
  const complete = start === 1 && sizes.length === count
  // Recompute the cursor even when the context window imposes a second, smaller cap.
  const render = (cap: number) => {
    for (let n = sizes.length; n > 0; n--) {
      const next = start + n
      const more = next <= count ? `\n[next start=${next}]` : ''
      if (sizes[n - 1]! + more.length <= cap) return header + rows.slice(0, n).join('\n') + more
    }
    if (!count) return clip(header, cap)
    const note = `\n[line ${start} clipped${start < count ? ', next start=' + (start + 1) : ''}]`
    if (cap <= header.length + note.length) return clip('[read truncated]', cap)
    return header + clip(rows[0]!, cap - header.length - note.length) + note
  }
  return { output: pagedRead(context, render, complete ? undefined : excerpt), complete }
}

// Report an exact count only for small, flat workspaces. Never disclose names.
export async function rootFileCount(root: string, signal: AbortSignal) {
  try {
    const dir = await opendir(await resolvePath(root, '.', signal))
    let count = 0
    for await (const entry of dir) {
      signal.throwIfAborted()
      if (blocked(entry.name)) continue
      if (!entry.isFile() || count === 4) return
      count++
    }
    return count
  } catch {
    signal.throwIfAborted()
    return undefined
  }
}

export async function* walk(
  start: string,
  signal: AbortSignal,
  options?: {
    skip: (name: string) => boolean
    onLink: () => void
  },
) {
  if ((await lstat(start)).isFile()) {
    yield start
    return
  }
  const queue = [start]
  let remaining = 4096
  for (const dir of queue) {
    signal.throwIfAborted()
    for await (const entry of await opendir(dir)) {
      signal.throwIfAborted()
      if (--remaining < 0) {
        yield null
        return
      }
      if (blocked(entry.name) || options?.skip(entry.name)) continue
      if (entry.isSymbolicLink()) {
        options?.onLink()
        continue
      }
      const path = join(dir, entry.name)
      if (entry.isDirectory()) queue.push(path)
      if (entry.isFile()) yield path
    }
  }
}

export async function scan(
  root: string,
  signal: AbortSignal,
  options: Scan,
  report?: (count: number, truncated: boolean) => void,
  matches?: Map<string, string>,
) {
  const { path = '.', limit = 80, glob, query } = options
  const start = await resolvePath(root, path, signal)
  const pattern = glob?.replaceAll('\\', '/').replace(/^(\.\/)+/, '')
  // Avoid expanding ranges or products of alternatives for every visited file.
  if (pattern && /\{.*(?:\{|\.\.)|[?*+@!]\(/.test(pattern))
    throw Error('Use a simple file glob, e.g. src/**/*.{js,ts}')
  const budget = { remaining: 32 * 1024 * 1024 }
  const rows: string[] = []
  const batch: string[] = []
  let remaining = 8192
  let truncated = false
  let skipped = 0

  // Limit in-flight reads while retaining traversal order in the resulting prompt.
  async function inspect(file: string) {
    const name = relative(root, file).split(sep).join('/')
    if (!query) return [name]
    let text
    try {
      text = await readText(file, signal, budget)
    } catch {
      signal.throwIfAborted()
      skipped++
      return []
    }
    const hits = numberedLines(text.content, limit + 1, 1, options, name + ':').rows
    if (hits.length && matches && matches.size <= 8 && (remaining -= text.stat.size) >= 0)
      matches.set(name, identity(text.stat) + ':' + revisionOf(text).version)
    return hits
  }

  async function flush() {
    const results = await Promise.all(batch.splice(0).map(inspect))
    rows.push(...results.flat())
    truncated ||= rows.length > limit || budget.remaining < 0
  }
  for await (const file of walk(start, signal)) {
    if (file === null) {
      truncated = true
      break
    }
    if (pattern !== undefined) {
      const target =
        pattern.includes('/') && file !== start
          ? relative(start, file).split(sep).join('/')
          : basename(file)
      if (!posix.matchesGlob(target, pattern)) continue
    }
    batch.push(file)
    if (batch.length >= 8) await flush()
    if (truncated) break
  }
  if (batch.length) await flush()
  const result = rows.slice(0, limit)
  if (truncated || skipped || remaining < 0) matches?.clear()
  report?.(result.length, truncated)
  if (truncated) result.push('[truncated; narrow path or query]')
  if (skipped) result.push(`[skipped ${skipped} files]`)
  return result.join('\n') || '(none)'
}
