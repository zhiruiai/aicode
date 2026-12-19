import { z } from 'zod'
import type { Replacement } from './approval.ts'
import { identity, type Snapshot } from './files.ts'
import type { Version } from './versions.ts'

const hunk = z.strictObject({ old: z.string().min(1), new: z.string() })
export const edit = hunk.partial().extend({
  edits: z.array(hunk).min(1).max(32).optional(),
  whole: z.boolean().optional(),
  version: z.string().optional(),
})

function mismatch(reason: string, { content, version }: Snapshot, visible = false) {
  if (visible) {
    const retry =
      content.length <= 1800
        ? 'Use whole:true, complete new text and version:"read". Omit old and edits.'
        : 'Use exact old text without line numbers and version:"read".'
    return Error(reason + ' ' + retry)
  }
  if (content.length <= 1800) {
    const data = JSON.stringify({ version, content })
    if (data.length <= 2200)
      return Error(
        reason +
          ' Use exact old text or whole=true with this version and complete new text.\nCurrent file: ' +
          data,
      )
  }
  return Error(
    reason + ' Read the relevant lines again and use exact old text without line numbers.',
  )
}

export function plan(before: Snapshot, args: z.output<typeof edit>, evidence?: Version) {
  const { old, new: replacement, edits, whole, version } = args
  if (edits && (old !== undefined || replacement !== undefined || whole))
    throw Error('Use edits alone. Omit top-level old, new and whole.')
  const pinned = version === 'read' || (whole && version === undefined)
  const wrongHash = version !== undefined && version !== 'read' && version !== before.version
  const current =
    evidence?.version === before.version && evidence.identity === identity(before.stat)
  if (pinned && !evidence)
    throw Error(
      whole
        ? 'Whole edit needs version or a visible complete file. Read it first.'
        : 'version:"read" needs a visible complete file. Read it first.',
    )
  if ((pinned || wrongHash) && evidence && !current)
    throw Error(
      'Stale version. File changed since the visible revision. Read again and preserve external changes.',
    )
  if (wrongHash) {
    if (current)
      throw Error('Stale version. File matches the visible revision. Retry with version:"read".')
    throw mismatch('Stale version.', before)
  }
  const { content } = before
  // On mixed-EOL input, coercing LF to CRLF can target a different occurrence.
  const crlf = content.includes('\r\n')
  const mixed = crlf && /(?<!\r)\n/.test(content)
  const normalize = (text: string) => (mixed ? text : text.replace(/\r?\n/g, crlf ? '\r\n' : '\n'))
  if (whole) {
    if (old !== undefined || replacement === undefined)
      throw Error('Use whole=true with complete new text and omit old.')
    let text = normalize(replacement)
    if (content.startsWith('\uFEFF') && !text.startsWith('\uFEFF')) text = '\uFEFF' + text
    return { text, ranges: undefined }
  }

  const changes =
    edits ?? (old && replacement !== undefined ? [{ old, new: replacement }] : undefined)
  if (!changes) throw Error('Provide old and new, edits, or whole=true with complete new text.')
  // Resolve every literal against the same input, including overlapping matches.
  const ranges = changes.map((change, index) => {
    const original = normalize(change.old)
    const text = normalize(change.new)
    const start = content.indexOf(original)
    const label = edits ? 'Edit ' + (index + 1) : 'Hunk'
    if (start < 0) throw mismatch(label + ' not found.', before, current)
    if (content.indexOf(original, start + 1) >= 0)
      throw mismatch(label + ' must be unique. Include more surrounding lines.', before, current)
    if (original === text) throw Error(label + ' would leave the file unchanged.')
    return { start, end: start + original.length, text, index: index + 1 }
  })
  return combine(content, ranges)
}

export function combine(content: string, ranges: (Replacement & { index?: number })[]) {
  ranges.sort((a, b) => a.start - b.start)
  let cursor = 0
  const parts: string[] = []
  for (const [i, range] of ranges.entries()) {
    if (range.start < cursor)
      throw Error(
        `Edits ${ranges[i - 1]!.index ?? i} and ${range.index ?? i + 1} overlap. Combine them into one exact replacement.`,
      )
    parts.push(content.slice(cursor, range.start), range.text)
    cursor = range.end
  }
  parts.push(content.slice(cursor))
  return { text: parts.join(''), ranges }
}
