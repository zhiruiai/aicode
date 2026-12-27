import { z } from 'zod'
import type { Exchange } from '../context.ts'
import { maskCredentials } from '../redaction.ts'

const label = (limit: number) =>
  z
    .string()
    .min(1)
    .max(limit)
    .refine(
      (s) => s.isWellFormed() && !!s.trim() && !/[\p{Cc}\p{Bidi_Control}\u2028\u2029]/u.test(s),
    )
export const piSource = z.strictObject({ id: label(128), cwd: label(2048) })
export type PiSource = Readonly<z.infer<typeof piSource>>
const header = z.object({ type: z.literal('session'), version: z.literal(3), ...piSource.shape })
const id = label(128)
const entry = z.object({
  id,
  parentId: id.nullable(),
  type: z.string(),
  message: z.unknown().optional(),
})
type Entry = z.infer<typeof entry>
const edit = z.object({ targetId: id, replacement: z.object({ content: z.unknown() }).nullable() })
const message = z.object({
  role: z.string(),
  content: z.unknown().optional(),
  stopReason: z.string().optional(),
})

function text(content: unknown) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
}

// Pi v3 files are append-only. A parent must precede its child, so following
// parents from the last entry is linear, cycle-free and excludes siblings.
export function fromPi(rows: unknown[], visible: (text: string) => string) {
  const head = header.parse(rows[0])
  const clean = (s: string) => maskCredentials(visible(s))
  const source = piSource.parse({ id: clean(head.id), cwd: clean(head.cwd) })
  const entries = new Map<string, Entry>()
  const edits = new Map<string, z.infer<typeof edit>>()
  let leaf: Entry | undefined
  for (let i = 1; i < rows.length; i++) {
    leaf = entry.parse(rows[i])
    if (
      leaf.type === 'session' ||
      entries.has(leaf.id) ||
      (leaf.parentId !== null && !entries.has(leaf.parentId))
    )
      throw Error('Invalid Pi ancestry')
    entries.set(leaf.id, leaf)
    if (leaf.type === 'context_edit') edits.set(leaf.id, edit.parse(rows[i]))
  }
  const path: Entry[] = []
  const replacements = new Map<string, unknown>()
  while (leaf) {
    const change = edits.get(leaf.id)
    if (change && !replacements.has(change.targetId))
      replacements.set(change.targetId, change.replacement?.content)
    path.push(leaf)
    leaf = leaf.parentId === null ? undefined : entries.get(leaf.parentId)
  }
  const turns: Exchange[] = []
  const prompts: string[] = []
  for (const item of path.reverse()) {
    if (item.type !== 'message') continue
    const msg = message.parse(item.message)
    // Pi's bashExecution and other non-dialogue records need no content field.
    if (msg.role !== 'user' && msg.role !== 'assistant') continue
    if (msg.content === undefined) throw Error('Missing Pi message content')
    const content = replacements.has(item.id) ? replacements.get(item.id) : msg.content
    if (msg.role === 'user') {
      const input = text(content)
      if (input.trim()) prompts.push(input)
      continue
    }
    if (!prompts.length) continue
    const completed = !msg.stopReason || msg.stopReason === 'stop'
    if (
      msg.stopReason === 'toolUse' ||
      (completed && Array.isArray(content) && content.some((block) => block?.type === 'toolCall'))
    )
      continue
    if (completed) {
      // Keep in-turn steering in the same order and format as native exchanges.
      const prompt = clean(prompts.join('\n\n'))
      const answer = clean(text(content))
      if (prompt.trim() && answer.trim()) turns.push({ prompt, answer })
    }
    prompts.length = 0
  }
  if (!turns.length) throw Error('No completed Pi exchanges')
  return { turns, source }
}
