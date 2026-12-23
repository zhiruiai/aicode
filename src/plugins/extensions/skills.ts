import { constants } from 'node:fs'
import { lstat, open, opendir, realpath } from 'node:fs/promises'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { z } from 'zod'
import type { Context } from 'cordis'
import { defineTool } from '../../contracts.ts'
import { blocked, readText } from '../workspace/files.ts'

const maxBytes = 64 * 1024
export interface SkillEntry {
  name: string
  description: string
  manual?: (signal: AbortSignal) => Promise<string>
}

export function skillCommands(ctx: Context) {
  const entries: SkillEntry[] = []
  ctx.emit('skills/list', entries)
  const enabled = entries.length && ctx.tools.specs().some((tool) => tool.name === 'skill')
  return entries.filter(({ name, manual }) => (manual || enabled) && /^[\w-]{1,64}$/.test(name))
}

export const skillHeading = (name: string) => '请参考技能 ' + name + '。'

// Only explicit, user-selected skills take this path. Go through the normal
// dispatcher so denials, reloads and manual-only flags still apply at send time.
export async function skillReference(ctx: Context, name: string, signal: AbortSignal) {
  const [result] = await ctx.tools.batch(
    [{ id: crypto.randomUUID(), name: 'skill', arguments: JSON.stringify({ name }) }],
    signal,
  )
  if (!result?.ok) throw Error('技能不可用，请重新选择')
  return ['Skill ' + name + '\n' + result.content]
}

export async function skillPrompt(
  { name, manual }: SkillEntry,
  arg: string,
  signal: AbortSignal,
  format: (text: string) => string,
) {
  const request = manual
    ? '请参考以下技能 ' + name + '。\n' + format(await manual(signal))
    : skillHeading(name)
  const text = request + (arg ? '\n' + arg : '')
  if (text.length > 32768) throw Error('技能请求过长')
  return text
}

async function readSkill(path: string, signal: AbortSignal) {
  await inspect(path)
  return (await readText(path, signal, undefined, maxBytes)).content
}

function frontmatter(text: string) {
  const header = /^\uFEFF?---\r?\n([\s\S]*?)^---[ \t]*\r?$/m.exec(text)
  const fields = header?.index === 0 ? header[1]! : undefined
  const manual = /^disable-model-invocation:[ \t]*true[ \t]*(?:#.*)?$/im.test(fields ?? '')
  return { header: fields, manual }
}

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
  const queue = paths.map((input) => {
    if (!input.trim()) throw new Error('Skill path cannot be empty')
    return resolve(input)
  })
  for (const path of queue) {
    if (!(await inspect(path)).isDirectory()) {
      yield path
      continue
    }
    // A skill owns its subtree. Never discover examples or assets inside it as skills.
    const file = join(path, 'SKILL.md')
    try {
      if ((await inspect(file)).isDirectory()) throw new Error('Expected SKILL.md file')
      yield file
      continue
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    for await (const entry of await opendir(path)) {
      if (++count > 1024) throw new Error('Skill catalog exceeds 1024 entries')
      if (entry.isDirectory() && !entry.name.startsWith('.') && !blocked(entry.name))
        queue.push(join(path, entry.name))
    }
  }
}

// Only look at the first 4 KiB at registration. Full bodies are never in the prompt by default.
async function metadata(path: string) {
  await using handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  const { buffer, bytesRead } = await handle.read(Buffer.alloc(4096))
  const text = buffer.toString('utf8', 0, bytesRead).replace(/^\uFEFF/, '')
  const { header, manual } = frontmatter(text)
  if (bytesRead === 4096 && /^---\r?\n/.test(text) && header === undefined)
    throw Error('Skill frontmatter must fit in 4 KiB')
  const lines = header?.split(/\r?\n/) ?? []
  function field(key: string) {
    const index = lines.findIndex((line) => line.startsWith(key + ':'))
    if (index < 0) return
    const value = lines[index]!.slice(key.length + 1).trim()
    if (key !== 'description' || !/^[>|][-+]?$/.test(value))
      return value.replace(/^(['"])(.*)\1$/, '$2')
    const parts: string[] = []
    for (const line of lines.slice(index + 1)) {
      if (/^\S/.test(line)) break
      if (line.trim()) parts.push(line.trim())
    }
    return parts.join(' ')
  }
  const name = field('name') || basename(dirname(path))
  if (name.trim() !== name || !name || name.length > 64 || /\p{Cc}/u.test(name))
    throw new Error('Invalid skill name')
  const description = (field('description') || /^#\s+(.+)$/m.exec(text)?.[1] || name).slice(0, 128)
  return { name, description, path, manual }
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
  const entries: SkillEntry[] = Array.from(
    items.values(),
    ({ name, description, path, manual }) => ({
      name,
      description,
      manual: manual ? (signal: AbortSignal) => readSkill(path, signal) : undefined,
    }),
  ).sort((a, b) => a.name.localeCompare(b.name))
  const listing = JSON.stringify(entries.filter((entry) => !entry.manual))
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
      if (!item || item.manual) throw new Error('Unknown skill')
      const content = await readSkill(item.path, signal)
      if (frontmatter(content).manual) throw new Error('Unknown skill')
      const next = offset + 20000
      return (
        content.slice(offset, next) +
        (next < content.length ? `\n[continue at offset ${next}]` : '')
      )
    },
  })
  return { ...tool, entries }
}
