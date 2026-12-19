import type { Context } from 'cordis'
import type { SkillEntry } from '../extensions/skills.ts'
import { recalledPrompt } from './editor.ts'
import type { Preferences, settings } from './settings.ts'
import type { TerminalUI } from './ui.ts'

interface Project {
  trusted: boolean
  templates: ReadonlyMap<string, string>
  message?: string
}
export interface ResourceSet extends Project {
  preferences: Preferences
  warning?: string
}
export interface TerminalResources {
  root: string
  initial: ResourceSet
  load(): Promise<ResourceSet>
  decide(trust: boolean): Promise<{ data: Project; save(): Promise<void> }>
  save(value: Preferences): Promise<string>
  report(text: string): Promise<string>
}

function expand(body: string, args: string) {
  const values = args.split(/\s+/)
  let length = 0
  const text = body.replace(/\$(?:ARGUMENTS\b|@|[1-9]\d?\b)/g, (item) => {
    const value =
      item === '$ARGUMENTS' || item === '$@' ? args : (values[Number(item.slice(1)) - 1] ?? '')
    length += value.length
    if (length > 32768) throw Error('展开后的模板过长')
    return value
  })
  const prompt = recalledPrompt(text)
  if (!prompt.trim() || prompt.length > 32768) throw Error('模板展开后为空或过长')
  return prompt
}

export function registerResources(
  ctx: Context,
  ui: Pick<TerminalUI, 'setDraft' | 'select'>,
  prefs: ReturnType<typeof settings>,
  resources: TerminalResources | undefined,
  signal: () => AbortSignal,
) {
  const { dialog } = ctx
  let project: Project | undefined
  const skills = new Map<string, () => void>()
  function syncSkills() {
    const list: SkillEntry[] = []
    ctx.emit('skills/list', list)
    for (const dispose of skills.values()) dispose()
    skills.clear()
    const reserved = new Set(dialog.commands())
    const enabled = list.length && ctx.tools.specs().some((tool) => tool.name === 'skill')
    for (const { name, description, manual } of list) {
      if (!manual && !enabled) continue
      const key = 'skill:' + name
      if (!/^[\w-]{1,64}$/.test(name) || reserved.has('/' + key) || skills.has(key)) continue
      skills.set(
        key,
        dialog.add(key, '技能 · ' + description, async (arg) => {
          const request = manual
            ? '请参考以下技能 ' + name + '。\n' + recalledPrompt(await manual(signal()))
            : '请使用 skill 工具读取并参考技能 ' + name + '。'
          const text = request + (arg ? '\n' + arg : '')
          if (text.length > 32768) throw Error('技能请求过长')
          ui.setDraft(text)
          return '技能请求已填入草稿，请核对后发送'
        }),
      )
    }
  }
  const commands = new Map<string, () => void>()
  function validate(next: Project) {
    const reserved = new Set(dialog.commands())
    for (const key of next.templates.keys()) {
      if (!commands.has(key) && reserved.has('/' + key)) throw Error('模板命令冲突 · /' + key)
    }
  }
  function replace(next: Project) {
    validate(next)
    for (const [name, dispose] of commands)
      if (!next.templates.has(name)) {
        dispose()
        commands.delete(name)
      }
    for (const name of next.templates.keys())
      if (!commands.has(name)) {
        commands.set(
          name,
          dialog.add(name, '项目模板 · 填入草稿', (arg) => {
            ui.setDraft(expand(project!.templates.get(name)!, arg))
            return '模板已填入草稿，请核对后发送'
          }),
        )
      }
    project = next
  }
  using pending = new DisposableStack()
  pending.defer(() => {
    for (const dispose of commands.values()) dispose()
  })
  pending.defer(() => {
    for (const dispose of skills.values()) dispose()
  })
  syncSkills()
  pending.defer(
    ctx.on('prompt/extend', (notes) => {
      if (project?.message) notes.push(project.message)
    }),
  )
  pending.defer(
    dialog.add('trust', '查看、信任或停用项目指南与模板', async (arg) => {
      if (!resources) throw Error('宿主未配置项目资源存储')
      if (arg) throw Error('请使用 /trust 在面板中选择')
      const choice = await ui.select('项目信任 · ' + resources.root, [
        '保持当前状态 · ' + (project?.trusted ? '已信任' : '未信任'),
        '信任此目录 · 自动向模型提供 AGENTS.md，启用 .aicode/prompts 模板',
        '停用项目自动加载 · 保留显式启动参数',
      ])
      if (!choice || signal().aborted) return ''
      const trusted = choice === 1
      const { data, save } = await resources.decide(trusted)
      validate(data)
      signal().throwIfAborted()
      await save()
      replace(data)
      resources.initial = { ...data, preferences: resources.initial.preferences }
      return (
        (trusted ? '已信任' : '已停用自动加载') +
        ' · ' +
        resources.root +
        ' · 写入、执行与审批权限不变'
      )
    }),
  )
  pending.defer(
    ctx.on('dialog/reload', async () => {
      const current = signal()
      const stages: Array<() => void> = []
      const next = await resources?.load()
      if (next) {
        validate(next)
        stages.push(prefs.prepare(next.preferences))
      }
      await ctx.parallel('resources/prepare', stages)
      const extensions = ctx.get('extensions')
      const plugins = extensions?.list() ?? []
      if (plugins.length) {
        const yes = await ui.select('重载以下入口将运行宿主代码', [
          '取消',
          '重载 · ' + plugins.map((x) => x.name).join('、'),
        ])
        if (yes !== 1) return ''
      }
      current.throwIfAborted()
      if (plugins.length) await extensions!.reloadAll()
      current.throwIfAborted()
      if (next) validate(next)
      for (const apply of stages) apply()
      if (next) replace(next)
      syncSkills()
      if (resources && next) resources.initial = next
      return (
        '已重载 · ' +
        plugins.length +
        ' 个扩展 · ' +
        (project?.templates.size ?? 0) +
        ' 个模板 · 技能、上下文和终端设置'
      )
    }),
  )
  if (resources) {
    const init = resources.initial
    try {
      replace(init)
    } catch {
      // A template collision must not lock the operator out of the trust menu.
      init.warning = '项目模板与命令冲突，已暂停项目自动加载。请检查 /reload'
    }
  }
  const active = pending.move()
  return () => active.dispose()
}
