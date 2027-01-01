import { z } from 'zod'
import type { Replacement } from './approval.ts'
import type { Snapshot } from './files.ts'
import { path } from './schema.ts'

const hunk = z.strictObject({
  old: z.string().min(1),
  new: z.string(),
})

// Like Pi's prepareEditArguments, unwrap a serialized list or a singleton
// before validation. Never guess missing fields or relax the item schema.
export function editList<T extends z.ZodObject>(item: T) {
  return z.preprocess((value) => {
    if (typeof value === 'string') {
      try {
        value = JSON.parse(value)
      } catch {
        return value
      }
    }
    return value && typeof value === 'object' && !Array.isArray(value) ? [value] : value
  }, z.array(item).min(1).max(32))
}

export const edit = z
  .strictObject({
    path,
    whole: z
      .boolean()
      .optional()
      .describe('Complete new text, omit old. Requires attachment, full read or version.'),
    ...hunk.partial().shape,
    edits: editList(hunk).optional(),
    version: z.string().optional(),
  })
  .superRefine(({ edits, old, new: text, whole }, ctx) => {
    const reject = (message: string) => ctx.addIssue({ code: 'custom', message })
    if (edits) {
      if (old !== undefined || text !== undefined || whole)
        reject('Use {path,edits:[{old,new}]}. Omit top-level old, new and whole.')
    } else if (text === undefined) reject('Missing new. Supply replacement text in new.')
    else if (!whole && old === undefined)
      reject('Missing old. Give exact text to replace, or set whole:true for a complete file.')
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

// Locate an exact anchor on either side of a typo. Only a complete visible
// revision may echo source. A hint never supplies a replacement range.
function nearby(content: string, old: string, visible: boolean) {
  const needle = old.trim()
  for (const end of [false, true]) {
    for (let n = Math.min(24, needle.length); n >= 8; n -= 8) {
      const anchor = end ? needle.slice(-n) : needle.slice(0, n)
      const at = content.indexOf(anchor)
      if (at < 0) continue
      if (content.indexOf(anchor, at + 1) >= 0) break
      const start = Math.max(content.lastIndexOf('\n', at) + 1, at - 80)
      let line = 1
      for (let i = 0; i < start; i++) if (content[i] === '\n') line++
      if (!visible) return `Read near line ${line} for exact old text.`
      const fragment = content.slice(start, start + 240).split('\n', 1)[0]
      return `Retry with exact text near line ${line} (data): ${JSON.stringify(fragment)}`
    }
  }
  return
}

export function plan(
  before: Snapshot,
  args: z.output<typeof edit>,
  evidence?: 'current' | 'stale',
) {
  const { old, new: replacement, edits, whole, version } = args
  const pinned = version === 'read' || (whole && version === undefined)
  const wrongHash = version !== undefined && version !== 'read' && version !== before.version
  const current = evidence === 'current'
  if (pinned && !evidence)
    throw Error(
      whole
        ? 'Whole edit needs version or a visible complete file. Read it first.'
        : 'version:"read" needs a visible complete file. Read it first.',
    )
  function checkRevision() {
    if (evidence === 'stale')
      throw Error(
        'Stale version. File changed since the visible revision. Read again and preserve external changes.',
      )
  }
  if (pinned || wrongHash) checkRevision()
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
    // A supplied old body is an additional guard, never permission to replace a fragment.
    if (old !== undefined && normalize(old) !== content)
      throw Error('Whole edit requires the complete old file. For a partial edit omit whole.')
    let text = normalize(replacement!)
    if (content.startsWith('\uFEFF') && !text.startsWith('\uFEFF')) text = '\uFEFF' + text
    return { text, ranges: undefined }
  }

  const changes = edits ?? [{ old: old!, new: replacement! }]
  // Resolve every literal against the same input, including overlapping matches.
  const ranges: (Replacement & { index: number })[] = []
  for (const [index, change] of changes.entries()) {
    const original = normalize(change.old)
    const text = normalize(change.new)
    const start = content.indexOf(original)
    const label = edits ? 'Edit ' + (index + 1) : 'Hunk'
    const second = start < 0 ? -1 : content.indexOf(original, start + 1)
    if (start < 0 || second >= 0) {
      checkRevision()
      if (start < 0) {
        const prior = ranges.find((range) => range.text === original)
        if (prior)
          throw Error(
            `${label} not found. Match the original file or merge with edit ${prior.index} that creates this text.`,
          )
        const hint = content.length > 1800 && nearby(content, original, current)
        if (hint) throw Error(`${label} not found. ${hint}`)
        throw mismatch(label + ' not found.', before, current)
      }
      let line = 1
      let firstLine = 1
      for (let i = 0; i < second; i++) {
        if (content[i] !== '\n') continue
        line++
        if (i < start) firstLine = line
      }
      const where =
        firstLine === line ? `twice on line ${line}` : `on lines ${firstLine} and ${line}`
      throw Error(`${label} must be unique. Matches ${where}. Include adjacent text in old.`)
    }
    if (original === text) throw Error(label + ' would leave the file unchanged.')
    ranges.push({ start, end: start + original.length, text, index: index + 1 })
  }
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
