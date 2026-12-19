import { z } from 'zod'
import { archiveRecord, type Archive } from './records.ts'
import { fromPi, type PiSource } from './pi.ts'
import { blocked, commit, readText, resolvePath } from '../workspace/files.ts'
import { printable } from '../redaction.ts'

const normalize = (text: string) => text.replace(/\r\n?/g, '\n')
const field = z
  .string()
  .transform(normalize)
  .refine((text) => text === printable(text))
const record = archiveRecord.safeExtend({ prompt: field, answer: field })
const htmlStart =
  '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; base-uri \'none\'"><title>AICode</title><main>'
const escape = (s: string) =>
  s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')

function destination(name: string, writing = false) {
  if (
    blocked(name) ||
    !/^[\p{L}\p{N}][\p{L}\p{N}_.-]{0,120}\.(?:jsonl|html)$/u.test(name) ||
    (!writing && !name.endsWith('.jsonl'))
  )
    throw Error('请提供 aicode-sessions 目录中的安全文件名，仅支持 JSONL 导入、JSONL 或 HTML 导出')
  return 'aicode-sessions/' + name
}

export function transfer(root: string, mask: (s: string) => string, signal: AbortSignal) {
  const visible = (text: string) => mask(printable(normalize(text)))
  function clean(row: Archive) {
    const prompt = visible(row.prompt)
    const result: Archive = { prompt, answer: visible(row.answer) }
    if (row.usage) {
      result.usage = { ...row.usage }
      if (row.usage.model && mask(row.usage.model) !== row.usage.model) delete result.usage.model
    }
    if (row.operations) {
      // Recompute the steering boundaries after masking. Never use an original
      // offset to expose a later correction when the displayed text is shorter.
      let start = 0,
        shown = ''
      result.operations = row.operations.map((item) => {
        const op = { ...item }
        if (mask(op.name) !== op.name) {
          op.name = 'unavailable'
          delete op.path
        }
        if (op.path && mask(op.path) !== op.path) delete op.path
        if (prompt !== row.prompt) {
          shown += visible(row.prompt.slice(start, op.promptEnd))
          start = op.promptEnd
          op.promptEnd = shown.length
        }
        return op
      })
      if (prompt !== row.prompt && shown + visible(row.prompt.slice(start)) !== prompt)
        throw Error('Cannot safely mask a split prompt')
    }
    return result
  }
  return {
    async save(name: string, rows: readonly Archive[]) {
      const path = destination(name, true)
      if (!rows.length) throw Error('当前会话没有问答可导出')
      const turns = rows.map(clean)
      const text = name.endsWith('.jsonl')
        ? turns.map((turn) => JSON.stringify(turn)).join('\n') + '\n'
        : htmlStart +
          turns
            .map(
              ({ prompt, answer }, i) =>
                '<article><h2>#' +
                (i + 1) +
                ' 用户</h2><pre>' +
                escape(prompt) +
                '</pre><h3>助手</h3><pre>' +
                escape(answer) +
                '</pre></article>',
            )
            .join('\n') +
          '</main>'
      await commit(root, path, text, signal)
      return path
    },
    async load(name: string): Promise<{ turns: Archive[]; source?: PiSource }> {
      const path = await resolvePath(root, destination(name), signal)
      const { content } = await readText(path, signal)
      signal.throwIfAborted()
      const rows: unknown[] = content
        .replace(/^\uFEFF/, '')
        .replace(/\r?\n$/, '')
        .split(/\r?\n/)
        .map((line, index) => {
          try {
            return JSON.parse(line)
          } catch {
            throw Error('无效 JSONL 记录 · 第 ' + (index + 1) + ' 行')
          }
        })
      const first = rows[0]
      if (first && typeof first === 'object' && 'type' in first && first.type === 'session') {
        try {
          return fromPi(rows, visible)
        } catch {
          throw Error('无效 Pi v3 会话，或当前分支没有完整问答')
        }
      }
      return {
        turns: rows.map((row, index) => {
          const parsed = record.safeParse(row)
          if (!parsed.success) throw Error('无效 JSONL 记录 · 第 ' + (index + 1) + ' 行')
          return clean(parsed.data)
        }),
      }
    },
  }
}
