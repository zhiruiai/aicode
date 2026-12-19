import { createHash } from 'node:crypto'
import { z } from 'zod'
import { defineTool, type Tool } from '../../contracts.ts'
import { resolvePath, readText } from '../workspace/files.ts'
import { numberedLines } from '../workspace/scan.ts'
import type { turn } from './turn.ts'

export const clientFiles = z.object({
  readTextFile: z.boolean().optional(),
  writeTextFile: z.boolean().optional(),
})
const path = z.string().min(1).max(2048)
const content = z
  .string()
  .max(128 * 1024)
  .refine((s) => s.isWellFormed() && !s.includes('\0'))
const read = z.object({ content })
const written = z.object({})

// Client buffer versions are distinct from disk snapshots.
export function bufferTools(
  root: string,
  writable: boolean | undefined,
  current: () => ReturnType<typeof turn> | undefined,
): Tool[] {
  async function snapshot(path: string, signal: AbortSignal) {
    const active = current()
    if (!active) throw Error('No active editor session')
    const file = await resolvePath(root, path, signal)
    await readText(file, signal)
    const result = read.safeParse(await active.buffer(file, signal))
    if (!result.success) throw Error('Expected a text buffer of at most 128 Ki characters')
    const { content } = result.data
    const version = createHash('sha256')
      .update('buffer\0')
      .update(content)
      .digest('hex')
      .slice(0, 16)
    return { active, file, content, version }
  }
  const tools: Tool[] = [
    defineTool({
      name: 'readBuffer',
      access: 'read',
      description:
        'Read an existing file from the editor, including unsaved changes. Separate from disk.',
      schema: z.strictObject({
        path,
        start: z.int().positive().default(1),
        limit: z.int().min(1).max(300).default(120),
      }),
      async run({ path, start, limit }, { signal }) {
        const { version, content } = await snapshot(path, signal)
        const { rows, count } = numberedLines(content, limit, start)
        return 'buffer ' + version + ' (' + count + ' lines)\n' + rows.join('\n')
      },
    }),
  ]
  if (writable)
    tools.push(
      defineTool({
        name: 'writeBuffer',
        access: 'write',
        description:
          'Replace the entire editor buffer after readBuffer. Client controls saving. Disk checks may not reflect it.',
        schema: z.strictObject({ path, content, version: z.string().regex(/^[a-f0-9]{16}$/) }),
        async run(input, { signal }) {
          const before = await snapshot(input.path, signal)
          if (before.version !== input.version) throw Error('Editor buffer changed. Read it again.')
          if (before.content === input.content) throw Error('Unchanged buffer')
          if (!written.safeParse(await before.active.buffer(before.file, signal, input)).success)
            throw Error('Editor write unconfirmed. Read it again.')
          return 'Client accepted the buffer. Check save status in the editor.'
        },
      }),
    )
  return tools
}
