import { lstat, opendir } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import { blocked, readText, resolvePath } from './files.ts'

// Avoid a full split for dense files. Only requested lines survive this pass.
export function numberedLines(text: string, limit: number, start = 1, query?: string) {
  const rows: string[] = []
  let count = 0
  for (let offset = 0; offset < text.length;) {
    const begin = offset
    const nl = text.indexOf('\n', offset)
    const end = nl < 0 ? text.length : nl
    offset = end + 1
    count++
    if (count < start || rows.length >= limit) continue
    let line = text.slice(begin, nl >= 0 && text[end - 1] === '\r' ? end - 1 : end)
    if (query) {
      const at = line.indexOf(query)
      if (at < 0) continue
      const from = Math.max(0, at - 120)
      const to = at + query.length + 160
      line = (from ? '…' : '') + line.slice(from, to) + (to < line.length ? '…' : '')
    }
    rows.push(`${count}: ${line}`)
    if (query && rows.length === limit) break
  }
  return { rows, count }
}

// A fresh project needs no recursive list round-trip. Disclose no names.
export async function emptyRoot(root: string, signal: AbortSignal) {
  try {
    const dir = await opendir(await resolvePath(root, '.', signal))
    for await (const entry of dir) {
      signal.throwIfAborted()
      if (!blocked(entry.name)) return false
    }
    return true
  } catch {
    signal.throwIfAborted()
    return false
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
  { path = '.', limit = 80, query }: { path?: string; limit?: number; query?: string },
  report?: (count: number, truncated: boolean) => void,
) {
  const start = await resolvePath(root, path, signal)
  const budget = { remaining: 32 * 1024 * 1024 }
  const rows: string[] = []
  const batch: string[] = []
  let truncated = false
  let skipped = 0

  // Limit in-flight reads while retaining traversal order in the resulting prompt.
  async function inspect(file: string) {
    const name = relative(root, file).split(sep).join('/')
    if (!query) return [name]
    let content: string
    try {
      content = (await readText(file, signal, budget)).content
    } catch {
      signal.throwIfAborted()
      skipped++
      return []
    }
    if (!content.includes(query)) return []
    return numberedLines(content, limit + 1, 1, query).rows.map((row) => `${name}:${row}`)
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
    batch.push(file)
    if (batch.length >= 8) await flush()
    if (truncated) break
  }
  if (batch.length) await flush()
  const result = rows.slice(0, limit)
  report?.(result.length, truncated)
  if (truncated) result.push('[truncated; narrow path or query]')
  if (skipped) result.push(`[skipped ${skipped} files]`)
  return result.join('\n') || '(none)'
}
