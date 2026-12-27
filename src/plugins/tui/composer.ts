import type { Context } from 'cordis'
import { Editor, recalledPrompt } from './editor.ts'
import { Picker } from './picker.ts'
import type { Key } from 'node:readline'
import type { redactor } from '../redaction.ts'

interface Options {
  ctx: Context
  root: string
  signal: AbortSignal
  filter: ReturnType<typeof redactor>
  busy: () => boolean
  run: (line: string) => void
}

export function composer({ ctx, root, signal, filter, busy, run }: Options) {
  const { dialog, sessions } = ctx
  const drafts = new Map<string, string>()
  let create = () => new Editor()
  let editor = create()
  const picker = new Picker()
  let hint = ''
  let selected = 0
  let lastToken = ''

  function matches(token: string) {
    return dialog.commands().filter((name) => name.startsWith(token))
  }
  function suggest() {
    const token = editor.token
    if (token !== lastToken) {
      selected = 0
      lastToken = token ?? ''
    }
    if (!token?.startsWith('/') || editor.cursor !== editor.text.length || selected < 0) return
    const names = matches(token)
    if (!names.length) return
    selected %= names.length
    return { token, names }
  }
  const describe = (name: string) => name + '  ' + filter.mask(dialog.describe(name))
  function suggestionKey(key: Key) {
    const menu = suggest()
    if (!menu || key.ctrl || key.meta || key.shift) return false
    const { names, token } = menu
    if (key.name === 'escape') selected = -1
    else if (key.name === 'down' || key.name === 'up')
      selected = (selected + names.length + (key.name === 'up' ? -1 : 1)) % names.length
    else if (key.name === 'return' || key.name === 'tab') {
      if (key.name === 'return' && !selected && names.includes(token)) return false
      editor.complete(token, names[selected]!)
      hint = '已填入命令 · Enter 执行'
      lastToken = ''
    } else return false
    return true
  }

  function switchDraft(before: string) {
    if (editor.text) {
      drafts.delete(before)
      drafts.set(before, editor.text)
      if (drafts.size > 32) drafts.delete(drafts.keys().next().value!)
    }
    editor = create()
    editor.setDraft(drafts.get(dialog.name) ?? '')
    drafts.delete(dialog.name)
  }
  function footer(running: boolean, idle: string) {
    const token = editor.token
    const match = token?.startsWith('/') ? matches(token).join('  ') : ''

    if (picker.scanning) return '正在查找文件…'
    return (
      hint ||
      match ||
      (running ? 'Enter 纠偏 · Ctrl+Q 后续 · Alt+Q 取回 · /queue 查看 · Esc 中断' : idle)
    )
  }
  function fill(value: string, message: string) {
    hint = editor.setDraft(value) ? message : '超过输入长度限制，草稿已保留'
  }
  function browseSessions() {
    if (busy()) {
      hint = '请先完成运行中和排队中的任务'
      return
    }
    const saved = new Map(sessions.list().map(({ name, turns }) => [name, turns]))
    const interrupted = ctx.get('tasks')?.firstTurnDrafts()
    for (const name of interrupted?.keys() ?? []) saved.set(name, 0)
    for (const name of drafts.keys()) if (!saved.has(name)) saved.set(name, 0)
    picker.open(
      '切换会话',
      [...saved]
        .filter(
          ([name]) =>
            name !== dialog.name && !/[\p{Cc}\p{Bidi_Control}]/u.test(name) && name === name.trim(),
        )
        .map(([name, turns]) => ({
          label:
            `${filter.mask(name)}  ·  ${turns} 轮${drafts.has(name) ? '  ·  草稿' : ''}` +
            (interrupted?.has(name) ? '  ·  首轮中断 · /resume-task' : ''),
          choose() {
            if (busy()) return
            const stillAvailable = interrupted?.get(name)
            if (stillAvailable && !stillAvailable()) {
              hint = '任务草稿已变化，请重新选择会话'
              return
            }
            run((!stillAvailable && sessions.has(name) ? '/switch ' : '/new ') + name)
          },
        })),
    )
  }
  function browseHistory() {
    const prompts = new Set([
      ...editor
        .recent()
        .filter((s) => !s.startsWith('/'))
        .map(filter.mask),
      ...sessions
        .history(dialog.name)
        .reverse()
        .map((x) => filter.mask(x.prompt)),
    ])
    picker.open(
      '历史输入',
      [...prompts].map((prompt) => ({
        label: prompt,
        choose: () => fill(recalledPrompt(prompt), '已填入历史输入 · Enter 发送'),
      })),
    )
  }
  function browseCommands(names: string[], token?: string) {
    picker.open(
      '选择命令',
      names.map((name) => ({
        label: describe(name),
        choose: () => {
          if (token) editor.complete(token, name)
          else fill(name + ' ', '已填入命令 · Enter 执行')
        },
      })),
    )
  }
  async function complete() {
    const token = editor.token
    if (!token) return
    const accept = (value: string) => {
      editor.complete(token, value)
      hint = ''
    }
    if (token.startsWith('/')) {
      const names = matches(token)
      if (names.length === 1) accept(names[0]!)
      else browseCommands(names, token)
    } else {
      hint = ''
      await picker.files(root, signal, token, accept)
      if (picker.view) hint = ''
    }
  }

  return {
    setEditor(factory: () => Editor) {
      const next = factory()
      if (!next.setDraft(editor.text)) throw Error('编辑器无法接收当前草稿')
      create = factory
      editor = next
    },
    get editor() {
      return editor
    },
    set hint(value: string) {
      hint = value
    },
    footer,
    suggestionKey,
    suggestions() {
      const menu = suggest()
      if (menu)
        return {
          title: '命令建议',
          items: menu.names.map(describe),
          selected,
          inline: true,
          focus(index: number) {
            if (editor.token === menu.token) selected = index
          },
          hint: '↑↓ 选择 · Tab 填入 · Enter 执行完整命令 · Esc 收起',
        }
      return undefined
    },
    picker,
    complete,
    switchDraft,
    browseSessions,
    browseHistory,
    browseCommands: () => browseCommands(dialog.commands()),
  }
}
