import { confirm, type Approval } from '../approval.ts'

export interface Replacement {
  start: number
  end: number
  text: string
}

export interface FileChange {
  path: string
  kind: 'create' | 'edit'
  diff: string
  batch?: boolean
}

export type FileApproval = Approval<FileChange>

// A bounded 1 MiB file can contain over a million blank lines. Index offsets
// instead of allocating a separate string for each line. Retain line endings.
function lines(text: string) {
  const offsets = new Uint32Array(text.length + 1)
  let count = 0
  for (let offset = 0; offset < text.length;) {
    offsets[count++] = offset
    const lf = text.indexOf('\n', offset)
    offset = lf < 0 ? text.length : lf + 1
  }
  offsets[count] = text.length
  return { count, at: (i: number) => text.slice(offsets[i], offsets[i + 1]) }
}

function visible(line: string, focus: number) {
  const lf = line.endsWith('\n')
  const text = lf ? line.slice(0, -1) : line
  const escape = (value: string) =>
    value.replace(/[\p{Cc}\p{Bidi_Control}\u2028\u2029\ufeff]/gu, (c) =>
      c === '\r'
        ? '\\r'
        : c === '\t'
          ? '\\t'
          : '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'),
    )
  const left = escape(text.slice(Math.max(0, focus - 200), focus))
  const right = escape(text.slice(focus, focus + 480))
  return (
    (focus > 200 || left.length > 200 ? '[truncated] ' : '') +
    (left.slice(-200) + right.slice(0, 480)).toWellFormed() +
    (focus + 480 < text.length || right.length > 480 ? ' [truncated]' : '') +
    (lf ? '' : '\n\\ No newline at end of file')
  )
}

// Remove common full lines and keep two context lines on either side.
function hunk(
  old: ReturnType<typeof lines>,
  next: ReturnType<typeof lines>,
  oldLine: number,
  newLine: number,
) {
  const shared = Math.min(old.count, next.count)
  let first = 0,
    tail = 0
  while (first < shared && old.at(first) === next.at(first)) first++
  while (first + tail < shared && old.at(old.count - 1 - tail) === next.at(next.count - 1 - tail))
    tail++
  const from = Math.max(0, first - 2)
  const skip = Math.max(0, tail - 2)
  const range = (n: number, offset: number) => `${offset + (n ? from + 1 : 0)},${n - from - skip}`
  const rows = [`@@ -${range(old.count, oldLine)} +${range(next.count, newLine)} @@`]
  // Keep the differing columns in view even on a long minified line.
  let focus = 0
  if (first + tail < shared) {
    const a = old.at(first),
      b = next.at(first)
    while (focus < a.length && a[focus] === b[focus]) focus++
  }
  function block(src: ReturnType<typeof lines>, mark: string, start: number, end: number) {
    let remaining = 4096
    for (let i = start; i < end; i++) {
      const row = mark + visible(src.at(i), i === first && mark !== ' ' ? focus : 0)
      if (i > start && i < end - 1 && (row.length > remaining || i - start >= 64)) {
        rows.push(`[truncated ${end - i - 1} lines]`)
        i = end - 2
        continue
      }
      rows.push(row)
      remaining -= row.length + 1
    }
  }
  block(old, ' ', from, first)
  block(old, '-', first, old.count - tail)
  block(next, '+', first, next.count - tail)
  block(next, ' ', next.count - tail, next.count - skip)
  return rows.join('\n')
}

function diff(
  path: string,
  previous: string | undefined,
  content: string,
  ranges: readonly Replacement[],
) {
  const before = previous ?? ''
  let output = '--- ' + (previous === undefined ? '/dev/null' : 'a/' + path) + '\n+++ b/' + path
  let left = 0,
    right = 0,
    oldLine = 0,
    newLine = 0
  function append(end: number, target: number) {
    const old = lines(before.slice(left, end))
    const next = lines(content.slice(right, target))
    const block = hunk(old, next, oldLine, newLine)
    if (output.length + block.length > 19900) {
      output += '\n[truncated remaining changes]'
      return false
    }
    output += '\n' + block
    left = end
    right = target
    oldLine += old.count
    newLine += next.count
    return true
  }
  // Split distant changes at known unchanged lines. Only original offsets
  // are needed; the accumulated length delta locates the same cut after edits.
  let delta = 0
  for (let i = 1; i < ranges.length; i++) {
    const prev = ranges[i - 1]!
    delta += prev.text.length - (prev.end - prev.start)
    const gap = before.slice(prev.end, ranges[i]!.start)
    const split = /^(?:[^\n]*\n){3}(?=(?:[^\n]*\n){3})/.exec(gap)
    if (!split) continue
    const cut = prev.end + split[0].length
    if (!append(cut, cut + delta)) return output
  }
  append(before.length, content.length)
  return output
}

export async function review(
  approve: FileApproval,
  path: string,
  previous: string | undefined,
  content: string,
  signal: AbortSignal,
  ranges: readonly Replacement[] = [],
  batch = false,
) {
  signal.throwIfAborted()
  const change: FileChange = {
    path,
    kind: previous === undefined ? 'create' : 'edit',
    diff: diff(path, previous, content, ranges),
    ...(batch && { batch }),
  }
  await confirm(approve, change, signal, 'File change denied by reviewer')
}
