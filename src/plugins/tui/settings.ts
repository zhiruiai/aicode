import type { Key } from 'node:readline'
import { z } from 'zod'
import type { Screen } from './screen.ts'
import type { TerminalUI } from './ui.ts'

const actions = {
  commands: '命令面板',
  sessions: '切换会话',
  history: '历史输入',
  search: '查找记录',
  tools: '工具与检查',
  expand: '展开详情',
  help: '快捷键',
  new: '新会话',
  model: '选择模型',
  next: '轮换模型',
  previous: '上一模型',
  thinking: '切换推理强度',
  clear: '清屏',
  copy: '复制回复',
  tree: '会话树',
  settings: '设置',
  edit: '外部编辑器',
  image: '粘贴图片',
}
export const commandKeys = {
  help: '/keys',
  new: '/new',
  model: '/model',
  next: '/model next',
  previous: '/model previous',
  thinking: '/thinking next',
  clear: '/clear',
  copy: '/copy',
  tree: '/tree',
  settings: '/settings',
  edit: '/editor',
  image: '/paste-image',
} as const

type Action = keyof typeof actions
export type TreeAction = '复制' | '问答' | '切换' | '问题' | '全部' | '有标签' | '标记' | '时间'
const common = {
  sessions: 'ctrl+s',
  history: 'ctrl+r',
  search: 'ctrl+f',
  tools: 'ctrl+t',
  new: 'ctrl+n',
  expand: 'ctrl+o',
  help: 'f1',
  thinking: 'shift+tab',
  copy: 'ctrl+x',
  tree: 'alt+t',
  settings: 'f2',
  edit: 'ctrl+g',
  previous: 'alt+p',
  image: 'alt+v',
}
const layouts: Record<'pi' | 'classic', Record<Action, string>> = {
  classic: { ...common, commands: 'ctrl+p', clear: 'ctrl+l', model: 'alt+l', next: 'alt+n' },
  pi: { ...common, commands: 'alt+d', clear: 'alt+l', model: 'ctrl+l', next: 'ctrl+p' },
}
export function keyName(key: Key) {
  return [key.ctrl && 'ctrl', key.meta && 'alt', key.shift && 'shift', key.name]
    .filter(Boolean)
    .join('+')
}
const shortcut = z
  .string()
  .toLowerCase()
  .regex(/^(?:(?:alt|ctrl(?:\+(?:alt|shift))?)\+[a-z]|f(?:[1-79]|1[0-2])|shift\+tab)$/)
  .refine(
    (k) =>
      !['ctrl+c', 'ctrl+d', 'ctrl+q', 'alt+q', 'ctrl+j', 'ctrl+m', 'ctrl+i', 'ctrl+h'].includes(k),
    'Reserved key',
  )
const color = z.int().min(0).max(255)
export const preferences = z.strictObject({
  profile: z.enum(['pi', 'classic']).optional(),
  theme: z.enum(['light', 'mono', 'dark']).optional(),
  expanded: z.boolean().optional(),
  mouse: z.boolean().optional(),
  inlineImages: z.boolean().optional(),
  bindings: z
    .partialRecord(z.enum(Object.keys(actions) as [Action, ...Action[]]), shortcut)
    .optional(),
  palette: z
    .strictObject({
      accent: color.optional(),
      muted: color.optional(),
      selection: color.optional(),
      success: color.optional(),
      warn: color.optional(),
      error: color.optional(),
      code: color.optional(),
    })
    .optional(),
})
export type Preferences = z.infer<typeof preferences>

export function settings(screen: Screen, ui: TerminalUI, initial?: Preferences) {
  const originalTheme = screen.theme
  let config = preferences.parse(initial ?? {})
  const extra = new Map<string, string>()
  let profile = config.profile ?? 'classic'
  function layout(value: typeof profile, values = config) {
    const result = new Map<string, Action>()
    for (const [action, key] of Object.entries({ ...layouts[value], ...values.bindings })) {
      if (result.has(key) || extra.has(key)) throw Error('快捷键冲突 · ' + key)
      result.set(key, action as Action)
    }
    return result
  }
  let bindings = layout(profile)
  function apply(values: Preferences) {
    const next = values.profile ?? 'classic'
    bindings = layout(next, values)
    config = values
    profile = next
    screen.theme = values.theme ?? originalTheme
    screen.palette = values.palette ?? {}
    screen.mouse = values.mouse ?? false
    screen.inlineImages = values.inlineImages ?? true
  }
  apply(config)
  const state = {
    expanded: config.expanded ?? false,
    prepare(input: Preferences) {
      const next = preferences.parse(input)
      layout(next.profile ?? 'classic', next)
      return () => {
        apply(next)
        state.expanded = next.expanded ?? false
      }
    },
    snapshot(): Preferences {
      return {
        ...config,
        profile,
        theme: screen.theme,
        expanded: state.expanded,
        mouse: screen.mouse,
        inlineImages: screen.inlineImages,
      }
    },
    get profile() {
      return profile
    },
    get hints() {
      return (
        [...bindings]
          .filter(([, a]) => ['help', 'commands', 'sessions', 'model'].includes(a))
          .map(([k, a]) => k + ' ' + actions[a])
          .join(' · ') + ' · @ 文件 · Tab 补全'
      )
    },
    register(value: string, command: string) {
      const key = shortcut.parse(value)
      if (bindings.has(key) || extra.has(key) || !/^\/[a-z][\w-]*(?: [^\r\n]*)?$/.test(command))
        throw Error('无效命令或快捷键冲突 · ' + key)
      extra.set(key, command)
      return () => {
        extra.delete(key)
      }
    },
    lookup(key: Key) {
      // readline leaves modified letters from CSI-u unnamed. Never infer a
      // missing Shift modifier from an ordinary Ctrl key on legacy terminals.
      const chord =
        key.sequence?.startsWith('\x1b[') && /^(\d{2,3});([67])u$/.exec(key.sequence.slice(2))
      const name = chord
        ? (chord[2] === '6' ? 'ctrl+shift+' : 'ctrl+alt+') +
          String.fromCharCode(Number(chord[1])).toLowerCase()
        : keyName(key)
      return { action: bindings.get(name), command: extra.get(name) }
    },
    treeKeys() {
      const keys = new Map<string, TreeAction>()
      keys.set('shift+l', '标记')
      keys.set('shift+t', '时间')
      if (!Object.values(config.bindings ?? {}).includes('ctrl+l') && !extra.has('ctrl+l'))
        keys.set('ctrl+l', '有标签')
      for (const [key, action] of bindings) {
        if (action === 'copy') keys.set(key, '复制')
        if (action === 'tools') keys.set(key, '问答')
        if (action === 'expand') keys.set(key, '切换')
      }
      if (!bindings.has('ctrl+u') && !extra.has('ctrl+u')) keys.set('ctrl+u', '问题')
      if (!bindings.has('ctrl+a') && !extra.has('ctrl+a')) keys.set('ctrl+a', '全部')
      return keys
    },
    help() {
      return [
        '快捷键 · ' + profile,
        ...Array.from(bindings, ([key, action]) => key + '  ' + actions[action]),
        ...Array.from(extra, ([key, cmd]) => key + '  ' + cmd),
        'Tab  / 或 @ 补全 · Ctrl+J 换行 · Ctrl+Z 撤销 · Ctrl+Y 重做',
        'Enter 纠偏 · Ctrl+Q 后续 · Alt+Q 取回 · Esc 取消 · Ctrl+D 退出',
        'F8 单次审批 · N / Esc / Enter 拒绝',
      ].join('\n')
    },
    async open(save?: () => Promise<string>) {
      const i = await ui.select('终端设置 · 本次运行', [
        '键位方案 · ' + profile,
        '配色主题 · ' + screen.theme,
        '工具详情 · ' + (state.expanded ? '展开' : '折叠'),
        '快捷键一览',
        '鼠标滚动与菜单 · ' + (screen.mouse ? '开启' : '关闭'),
        '支持时预览图片 · ' + (screen.inlineImages ? '开启' : '关闭'),
        ...(save ? ['保存当前项目的终端偏好'] : []),
      ])
      if (i === 0) {
        const selection = await ui.select('选择键位', [
          'Pi · Ctrl+L 选模型，Ctrl+P 轮换',
          'Classic · Ctrl+P 命令面板，Ctrl+L 清屏',
        ])
        if (selection !== undefined) {
          const next = selection === 0 ? 'pi' : 'classic'
          bindings = layout(next)
          profile = next
          return '当前键位 · ' + (selection === 0 ? 'Pi' : 'Classic')
        }
      } else if (i === 1) {
        const names = ['dark', 'light', 'mono'] as const
        const value = await ui.select('选择配色', names)
        if (value !== undefined) screen.theme = names[value]!
        return '主题 · ' + screen.theme
      } else if (i === 2) {
        state.expanded = !state.expanded
        return '工具详情 · ' + (state.expanded ? '展开' : '折叠')
      } else if (i === 3) return state.help()
      else if (i === 4) {
        screen.mouse = !screen.mouse
        return '鼠标 · ' + (screen.mouse ? '开启' : '关闭')
      } else if (i === 5) {
        screen.inlineImages = !screen.inlineImages
        return '图片预览 · ' + (screen.inlineImages ? '开启' : '关闭')
      } else if (i === 6 && save) return save()
      return ''
    },
  }
  return state
}
