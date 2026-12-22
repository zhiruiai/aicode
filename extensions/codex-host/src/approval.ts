import { acpFileChanges } from '@codexhost/adapter-acp'
import type { HostFileChange } from '@codexhost/harness-adapter'

// Older clients render the entire description as a paragraph.
function details(title: string, text: string, change?: HostFileChange) {
  const sample = text.slice(0, 280).split('\n', 4).join('\n').trimEnd()
  return {
    title,
    description: sample.length < text.trimEnd().length ? sample + '\n…（仅显示片段）' : sample,
    subject: { type: 'nativeAction' as const, ...(change && { changes: [change] }) },
  }
}

function file(path: string, text: string, create: boolean) {
  const bytes = Buffer.byteLength(text)
  const size = bytes < 1024 ? bytes + ' B' : (bytes / 1024).toFixed(1) + ' KiB'
  let lines = Number(!!text && !text.endsWith('\n'))
  for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) lines++
  const title = (create ? '创建文件 ' : '整文件替换 ') + path + ' · ' + lines + ' 行 · ' + size
  if (!text) return details(title, create ? '空文件' : '清空文件内容')
  const summary = create ? '本次写入不会覆盖已有文件。' : '本次写入将覆盖原文件的全部内容。'
  if (lines > 4000 || text.length + lines > 100_000)
    return details(title, summary + '内容过长，未提供预览。')
  // A whole replacement carries only the new content. Show neutral lines, not a fictitious diff.
  const mark = create ? '+' : ' '
  const body = mark + text.replace(/\n(?!$)/g, '\n' + mark)
  return details(title, summary, {
    path,
    kind: create ? 'add' : 'update',
    unifiedDiff: (create ? '@@ -0,0 +1,' + lines + ' @@\n' : '') + body,
  })
}

// Host clamps approval descriptions at 500 code points. Never approve a partial command.
export function commandPreview(raw: unknown) {
  return JSON.stringify(raw).replace(
    /[\p{Cf}\u2028\u2029]/gu,
    (c) => '\\u{' + c.codePointAt(0)!.toString(16) + '}',
  )
}

export function approvalDetails(tool: string | null | undefined, raw: unknown, remember: boolean) {
  const input = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  if (tool === 'run' || tool === 'manageProcess') {
    const title =
      tool === 'manageProcess'
        ? '控制本机进程'
        : input.background === 'session'
          ? '在本机运行命令 · 回答后仍可继续，最长 5 分钟'
          : input.background === true
            ? '在本机运行本轮后台命令'
            : '在本机执行命令'
    return {
      title: title + ' · 具有当前用户权限',
      description: commandPreview(input),
      subject: { type: 'nativeAction' as const },
    }
  }
  const { path, query } = input
  if (tool === 'web_search' && typeof query === 'string')
    return details(
      remember
        ? '搜索 · 允许本次会话后，重连前的搜索词将直接发给 Exa'
        : '联网搜索 · 本次关键词发送至 Exa',
      query,
    )
  const result = preview(tool, input)
  if (remember && typeof path === 'string')
    result.title = '记住授权涵盖普通文件新建及覆盖 · ' + result.title
  return result
}

function preview(tool: string | null | undefined, input: Record<string, unknown>) {
  const { path, content, whole, new: next, query, line, column } = input
  if (typeof path === 'string') {
    if (tool === 'write' && typeof content === 'string') return file(path, content, true)
    if (tool === 'edit') {
      if (whole === true && typeof next === 'string') return file(path, next, false)
      const edits = Array.isArray(input.edits) ? input.edits : [input]
      if (
        edits.length &&
        edits.every((e) => typeof e?.old === 'string' && typeof e.new === 'string')
      ) {
        const parts = acpFileChanges(
          edits.map((e) => ({
            type: 'diff',
            path,
            oldText: e.old,
            newText: e.new,
          })),
        )
        const title = '修改文件 ' + path + ' · ' + edits.length + ' 处（片段）'
        if (parts.length !== edits.length)
          return details(title, '无法完整预览，请核对修改后再允许。')
        const unifiedDiff = parts
          .map((p) => p.unifiedDiff.slice(p.unifiedDiff.indexOf('\n@@ ') + 1))
          .join('')
        return details(title, unifiedDiff, {
          path,
          kind: 'update',
          unifiedDiff,
          diffScope: 'fragment',
        })
      }
    }
    if (tool === 'rename' && typeof query === 'string')
      return details(
        '重命名符号 ' + path + ':' + line + ':' + column,
        '新名称 ' + query + '（可能涉及多个文件）',
      )
  }
  return details(tool ?? 'AICode', JSON.stringify(input))
}
