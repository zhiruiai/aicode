import { mkdir, realpath } from 'node:fs/promises'
import { basename, isAbsolute } from 'node:path'
import { z } from 'zod'
import type { Plugin } from '../core/index.ts'
import { environment } from './command.ts'
import { privateTools } from './mcp/index.ts'
import { stdio } from './mcp/stdio.ts'
import { historyMask, redactor } from './redaction.ts'

declare module 'cordis' {
  interface Context {
    projectMemory: (arg: string, signal?: AbortSignal) => Promise<string>
  }
}

const usage = '/memory save 主题 内容 · search 关键词 · list · forget 编号 · rsi'
const tag = 'aicodenote'
const saved = z.object({ id: z.int().positive(), project: z.string() })
const results = z.object({
  results: z
    .array(
      saved.extend({
        title: z.string(),
        topic_key: z.string().optional(),
        preview: z.string(),
        state: z.string(),
        truncated: z.boolean(),
      }),
    )
    .default([]),
})

// Engram can match CJK substrings. Keep overlapping pairs even when a dictionary
// splits a compound (e.g. 构建) into two single characters.
function keywords(text: string) {
  const terms = new Set<string>()
  const words = /(?=(\p{Script=Han}{2}))|[[\p{L}\p{N}]--\p{Script=Han}]{2,}/gv
  for (const match of text.toLowerCase().matchAll(words)) {
    const word = match[1] ?? match[0]
    if (word.length <= 48) terms.add(word)
    if (terms.size === 16) break
  }
  return [...terms]
}

/** The caller supplies a trusted executable and a private directory per canonical workspace. */
export function engram(
  program: string,
  root: string,
  hide = redactor().mask,
  workspace?: string,
): Plugin {
  if (!isAbsolute(program) || !isAbsolute(root)) throw Error('Engram requires absolute paths')
  return {
    name: 'engram',
    inject: workspace ? ['rsi', 'tools'] : [],
    async apply(ctx) {
      const exe = await realpath(program)
      await mkdir(root, { recursive: true, mode: 0o700 })
      const project = basename(root)
      const client = stdio(
        { name: 'engram', program: exe, args: ['mcp'], root, timeoutMs: 5000 },
        undefined,
        {
          ...environment(),
          // The private database has no repository. Don't spawn git to rediscover it.
          PATH: '',
          HOME: root,
          USERPROFILE: root,
          APPDATA: root,
          LOCALAPPDATA: root,
          ENGRAM_DATA_DIR: root,
          ENGRAM_NO_UPDATE_CHECK: '1',
        },
      )
      let drain: Promise<void> = Promise.resolve()
      ctx.effect(() => async () => {
        await drain
        await client.close()
      })
      const call = await privateTools(client)
      const mask = historyMask(hide)

      async function search(query: string, limit: number, signal?: AbortSignal, type = 'decision') {
        if (!query) return []
        const raw = await call(
          'mem_search',
          {
            query,
            type,
            limit,
            response_format: 'compact',
            match_mode: 'any',
          },
          signal,
        )
        return results
          .parse(JSON.parse(raw))
          .results.filter(
            (row) =>
              row.project === project &&
              row.title.startsWith((type === 'decision' ? tag : type) + ' '),
          )
          .map((row) => ({
            id: row.id,
            key: mask(row.topic_key ?? row.title.slice(tag.length + 1)),
            text: mask(row.preview),
            active: row.state === 'active' && !row.truncated,
          }))
      }

      async function saveNote(type: string, key: string, content: string, signal?: AbortSignal) {
        const title = (type === 'decision' ? tag : type) + ' ' + key
        const raw = await call('mem_save', { title, topic_key: key, content, type }, signal)
        const row = saved.parse(JSON.parse(raw))
        if (row.project !== project) throw Error('Unexpected Engram project')
        return row.id
      }

      const rsi =
        workspace &&
        (await import('./rsi/memory.ts')).experience(ctx, workspace, mask, {
          search,
          saveNote,
          enqueue(update) {
            drain = drain.then(update).catch(() => ctx.logger.warn('Skipped RSI memory update'))
          },
          flush: () => drain,
        })

      const command = async (arg: string, signal?: AbortSignal) => {
        const line = arg.trim()
        if (!line || line === 'help') return usage
        if (mask(line) !== line) return '检测到疑似凭据或控制字符，已拒绝处理。'
        const save = /^save +([\p{L}\p{N}][\p{L}\p{N}._-]{0,47}) +(\S.{0,239})$/u.exec(line)
        const forget = /^forget +#?([1-9]\d{0,14})$/.exec(line)
        const find = /^search +(.{1,240})$/.exec(line)
        try {
          if (line === 'rsi')
            return rsi ? await rsi(signal) : '自动经验未开启。请配置 --rsi-memory。'
          if (save) {
            const key = save[1]!.toLowerCase()
            const id = await saveNote('decision', key, save[2]!, signal)
            return '已保存项目记忆 #' + id + ' · ' + key
          }
          if (forget) {
            await drain
            await call(
              'mem_delete',
              {
                id: Number(forget[1]),
                expected_project: project,
                hard_delete: true,
              },
              signal,
            )
            return '已删除项目记忆 #' + forget[1]
          }
          if (!find && line !== 'list') return usage
          const query = find?.[1]?.trim()
          const rows = await search(query ? keywords(query).join(' ') || query : tag, 20, signal)
          const lines = rows.map((row) => '#' + row.id + ' ' + row.key + ' · ' + row.text)
          if (rows.length === 20) lines.push('最多显示 20 条，可用 /memory search 缩小范围。')
          return lines.join('\n') || '没有匹配的项目记忆。'
        } catch {
          signal?.throwIfAborted()
          return '未能确认记忆操作结果，请用 /memory list 核对记录和编号。'
        }
      }
      ctx.provide('projectMemory', command)
      const dialog = ctx.get('dialog')
      if (dialog) ctx.effect(() => dialog.add('memory', '管理项目记忆 · ' + usage, command))

      const pending = new WeakMap<AbortSignal, string>()
      ctx.on('agent/open', (signal, { prompt, mask: redact, attachments }) => {
        if (/^\s*\/memory(?:\s|$)/.test(prompt))
          throw Error('请在交互终端或 ACP 主会话中使用 /memory。')
        if (!attachments) pending.set(signal, mask(redact(prompt)).slice(0, 1024).toLowerCase())
      })
      ctx.on('agent/start', async (signal, _, data) => {
        const prompt = pending.get(signal)
        pending.delete(signal)
        if (!prompt || !data) return
        const terms = keywords(prompt)
        try {
          const deadline = AbortSignal.any([signal, AbortSignal.timeout(200)])
          // The topic may be at the end of a long request, outside the FTS term budget.
          const rows =
            terms.length === 16
              ? await search(tag, 32, deadline)
              : await search(terms.join(' '), 6, deadline)
          // A single incidental word in the body is too weak to spend context on.
          const hits = rows
            .filter(
              ({ key, text, active }) =>
                active &&
                (prompt.includes(key) ||
                  terms.filter((term) => text.toLowerCase().includes(term)).length >= 2),
            )
            .sort((a, b) => Number(prompt.includes(b.key)) - Number(prompt.includes(a.key)))
            .slice(0, 2)
          for (const { key, text } of hits) data.push('Project memory · ' + key + ' · ' + text)
        } catch {
          signal.throwIfAborted()
          ctx.logger.warn('Skipped project memory lookup')
        }
      })
    },
  }
}
