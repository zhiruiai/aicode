import { constants } from 'node:fs'
import { lstat, open, opendir, realpath } from 'node:fs/promises'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { z } from 'zod'
import { defineTool } from '../../contracts.ts'
import { readText } from '../workspace/files.ts'

const maxBytes = 64 * 1024
async function inspect(path: string) {
  const info = await lstat(path)
  if (info.isSymbolicLink() || relative(path, await realpath(path)))
    throw new Error('Skill paths cannot contain links')
  if (info.isDirectory()) return info
  if (!info.isFile() || info.nlink !== 1 || basename(path) !== 'SKILL.md')
    throw new Error('Expected a regular SKILL.md file')
  if (info.size > maxBytes) throw new Error('SKILL.md exceeds 64 KiB')
  return info
}

async function* files(paths: readonly string[]) {
  let count = 0
  for (const input of paths) {
    if (!input.trim()) throw new Error('Skill path cannot be empty')
    const path = resolve(input)
    if (!(await inspect(path)).isDirectory()) {
      yield path
      continue
    }
    for await (const entry of await opendir(path)) {
      if (++count > 1024) throw new Error('Skill catalog exceeds 1024 entries')
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue
      const file = join(path, entry.name, 'SKILL.md')
      try {
        if ((await inspect(file)).isDirectory()) throw new Error('Expected SKILL.md file')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
        throw error
      }
      yield file
    }
  }
}

// Only look at the first 4 KiB at registration. Full bodies are never in the prompt by default.
async function metadata(path: string) {
  await using handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  const { buffer, bytesRead } = await handle.read(Buffer.alloc(4096))
  const text = buffer.toString('utf8', 0, bytesRead).replace(/^\uFEFF/, '')
  const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)?.[1] ?? ''
  const field = (key: string) =>
    header
      .split(/\r?\n/)
      .find((line) => line.startsWith(key + ':'))
      ?.slice(key.length + 1)
      .trim()
      .replace(/^(['"])(.*)\1$/, '$2')
  const name = field('name') || basename(dirname(path))
  if (name.trim() !== name || !name || name.length > 64 || /\p{Cc}/u.test(name))
    throw new Error('Invalid skill name')
  const description = (field('description') || /^#\s+(.+)$/m.exec(text)?.[1] || name).slice(0, 128)
  return { name, description, path }
}

export async function skillTool(paths: readonly string[]) {
  if (paths.length > 100) throw new Error('Too many skill paths')
  const items = new Map<string, Awaited<ReturnType<typeof metadata>>>()
  for await (const path of files(paths)) {
    if (items.size >= 100) throw new Error('Skill catalog exceeds 100 skills')
    const item = await metadata(path)
    if (items.has(item.name)) throw new Error(`Duplicate skill: ${item.name}`)
    items.set(item.name, item)
  }
  const entries = Array.from(items.values(), ({ name, description }) => ({
    name,
    description,
  })).sort((a, b) => a.name.localeCompare(b.name))
  const listing = JSON.stringify(entries)
  const tool = defineTool({
    name: 'skill',
    access: 'read',
    description:
      'List available skills with {} or read untrusted Markdown by name. Use offset for long entries.',
    schema: z.strictObject({
      name: z.string().min(1).max(64).optional(),
      offset: z.int().nonnegative().optional(),
    }),
    async run({ name, offset = 0 }, { signal }) {
      if (name === undefined) return listing
      const item = items.get(name)
      if (!item) throw new Error('Unknown skill')
      await inspect(item.path)
      const { content } = await readText(item.path, signal, { remaining: maxBytes })
      const next = offset + 20000
      return (
        content.slice(offset, next) +
        (next < content.length ? `\n[continue at offset ${next}]` : '')
      )
    },
  })
  return { ...tool, entries }
}
