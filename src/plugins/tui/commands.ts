import type { Context } from 'cordis'
import type { Result } from '../agent.ts'
import type { Grants } from '../grants.ts'
import { version } from '../../version.ts'
import type { TuiOptions } from './index.ts'
import type { Screen, Display } from './screen.ts'
import type { PromptQueue } from './queue.ts'
import type { Reader } from './reader.ts'

import type { settings } from './settings.ts'
import { registerSessions } from './sessions.ts'
import type { pendingInput } from './pending.ts'
import { models } from './models.ts'
import { registerLearning } from './learning.ts'
import { registerSharing } from './sharing.ts'
import { registerResources } from './resources.ts'
import { registerMcp } from './mcp.ts'

interface Terminal {
  grants?: Grants
  approve: (title: string, body: string, signal: AbortSignal) => Promise<boolean>
  ctx: Context
  mask: (s: string) => string
  pending: ReturnType<typeof pendingInput>
  prefs: ReturnType<typeof settings>
  resume: () => void
  signal: () => AbortSignal
  edit: (signal: AbortSignal) => Promise<string>
  screen: Screen
  output: Display
  reader: Reader
  queue: PromptQueue
  options: TuiOptions
  clear: () => void
  retry: () => boolean
}

export function commands({
  grants,
  approve,
  ctx,
  mask,
  screen,
  reader,
  queue,
  options,
  output,
  clear,
  retry,
  prefs,
  resume,
  signal,
  pending,
  edit,
}: Terminal) {
  const { dialog, sessions } = ctx
  function copy(text: string) {
    if (Buffer.byteLength(text) > 64000) throw Error('内容超过 64000 字节，无法通过终端复制')
    output.write('\x1b]52;c;' + Buffer.from(text).toString('base64') + '\x07')
    return '已请求复制 · 需要终端支持 OSC 52'
  }
  const selection = models(ctx, ctx.ui, options, signal, copy)
  const empty = () => ({ tasks: 0, steps: 0, input: 0, output: 0, cached: 0, estimated: false })
  const totals = empty()
  const perSession = new Map<number, typeof totals>()
  function account(result: Pick<Result, 'estimated' | 'usage'>, steps = 0) {
    const id = sessions.identity(dialog.name)
    const targets = [totals]
    if (id !== undefined) {
      if (!perSession.has(id)) perSession.set(id, empty())
      targets.push(perSession.get(id)!)
    }
    for (const target of targets) {
      if (steps) target.tasks++
      target.steps += steps
      target.input += result.usage.input
      target.output += result.usage.output
      target.cached += result.usage.cached
      target.estimated ||= result.estimated
    }
  }
  const describe = (values: typeof totals) =>
    `${values.estimated ? '估算 ' : ''}${values.input} 输入 / ${values.output} 输出 / ${values.cached} 缓存 tokens`

  function record(result: Result, started: number) {
    const { input, output, cached } = result.usage
    account(result, result.steps)
    return `${result.steps} 步 · ${result.estimated ? '~' : ''}${input} 输入 / ${output} 输出 / ${cached} 缓存 · ${((Date.now() - started) / 1000).toFixed(1)}s`
  }
  const cleanups: Array<() => void> = []
  const command = (...args: Parameters<typeof dialog.add>) => cleanups.push(dialog.add(...args))
  const registerCommands = () => {
    cleanups.push(selection.dispose)
    if (grants)
      command('permissions', '管理当前会话和工作区授权 · reset 撤销', async (arg) => {
        const guard = signal()
        if (arg === 'reset' || arg === 'session') return grants.manage(arg, guard)
        if (arg) throw Error('请使用 /permissions、/permissions session 或 /permissions reset')
        const tools = ctx.tools
        const choices = [
          ...(tools.has('web_search') && ctx.get('exaQuery') ? grants.choices('search') : []),
          ...(tools.has('write') || tools.has('edit') ? grants.choices('files') : []),
          ...(tools.has('run') ? grants.commandChoices() : []),
        ]
        const index = await ctx.ui.select('授权范围 · ' + options.root, [
          '查看当前授权',
          ...choices.map((c) => c.name),
          '撤销当前会话授权',
          '撤销当前会话和工作区授权',
        ])
        if (index === undefined) return ''
        const choice = choices[index - 1]
        if (choice && (await approve('确认授权范围', choice.name + '\n' + options.root, guard)))
          await grants.grant(choice, guard)
        return grants.manage(
          index === choices.length + 2 ? 'reset' : index === choices.length + 1 ? 'session' : '',
          guard,
        )
      })
    const tasks = ctx.get('tasks')
    if (tasks) {
      let active: string | undefined
      let widget: (() => void) | undefined
      cleanups.push(
        ctx.on('task/plan', (plan, session) => {
          if (session !== dialog.name) return
          widget?.()
          const stage = (i: number) =>
            plan?.verify?.includes(i + 1) ? (i < plan.done ? ' · 已验收' : ' · 待验收') : ''
          active = plan?.steps
            .map(
              (label, i) =>
                (i < plan.done ? '✓ ' : i === plan.done ? '› ' : '· ') + label + stage(i),
            )
            .join('\n')
          if (plan)
            widget = ctx.ui.setWidget('aicode-plan', [
              '计划 ' +
                plan.done +
                '/' +
                plan.steps.length +
                ' · ' +
                (plan.steps[plan.done] ?? '步骤已完成，等待最终检查') +
                stage(plan.done),
            ])
        }),
        () => widget?.(),
      )
      command('plan', '查看当前计划与进度', () => active ?? '当前没有进行中的计划')
      command('resume-task', '恢复上次中断的任务和改动记录，确认后发送', () => {
        const draft = tasks.draft(dialog.name)
        if (!draft) throw Error('当前会话没有可恢复的任务')
        ctx.ui.setDraft(mask(draft))
        return '已恢复任务草稿 · 可编辑原任务，保留恢复信息，确认后发送'
      })
    }
    cleanups.push(registerMcp(ctx, ctx.ui, signal, copy))
    selection.register()
    cleanups.push(
      registerSessions(ctx, ctx.ui, options.root, mask, {
        attachSummary(text) {
          if (queue.count) throw Error('请先处理队列中的任务')
          pending.attachSummary(text)
        },
        copy,
        keys: prefs.treeKeys,
        usage() {
          const usage = perSession.get(sessions.identity(dialog.name) ?? -1)
          return usage ? '本次打开以来 · ' + describe(usage) : ''
        },
      }),
    )
    command('changelog', '查看终端版本更新', () =>
      [
        'AICode ' + version,
        'rc.30 · Pi RPC 与扩展、跨服务商切换、跨工作区分支、任务状态与 MCP 资源',
        'rc.29 · 授权管理、工具增减、编辑器模型切换、同工作区分支与非破坏性回滚',
        'rc.28 · 启动时续聊、会话树筛选与复制、分层技能、工具筛选和 RPC 纠偏',
        'rc.27 · 大仓库检索、精简工具说明、中断草稿恢复与验证详情、后台等待清理',
        'rc.26 · 代码插件按需加载、统一会话工具编号、静默作业等待与子任务草稿交接修复',
        'rc.25 · 编辑器附件与缓冲区、跨轮后台任务、多 Agent 交接、MCP 续传和多文件插件',
        'rc.24 · 可选工具回看、分支摘要、交互终端、ACP 会话恢复与策略成本',
        'rc.23 · 超限恢复、临界预算提示、可选任务笔记、后台进程与 npm 插件目录',
        'rc.13 · 计划分阶段验收、失败后重规划、纠错策略、类型推导和断言分开显示',
        'rc.12 · 示例区分能力检查、独立预期校验、模块入口变化复查',
        'rc.11 · 聚焦文件按需释放、嵌套条件类型诊断、八步任务恢复验证',
        'rc.10 · 可见文件版本引用、跨进程恢复计划、批量读取去重与独立对照评测',
        'rc.9 · --test-first 先测后改、深层依赖检查、按任务学习与重复评测',
        'rc.8 · 类型示例自动复查、连续整份重写、本地导入检查与末步预算优化',
        'rc.7 · 条件类型反例、重复输出去重、跨进程草稿保护和重命名冲突检查',
        'rc.6 · 跨文件重命名、调用关系、失败修复与任务草稿',
        'rc.5 · 项目信任、资源重载、本地模型、登录、工具节点、分享与学习策略',
        'rc.4 · 运行中 Enter 纠偏，Ctrl+Q 追加任务，Alt+Q 取回',
        '会话树 /tree · 定向摘要 /compact · 模型 /model · 设置 /settings',
        '图片 /attach · 会话导出 /export · 服务管理 /mcp · 插件终端控件',
        'rc.3 · 快捷命令、文件补全、任务队列和 F8 单次审批',
      ].join('\n'),
    )
    command('theme', 'dark | light | mono  切换配色', (arg) => {
      if (arg !== 'dark' && arg !== 'light' && arg !== 'mono')
        throw Error('/theme dark | light | mono')
      screen.theme = arg
      return '主题 · ' + arg
    })
    command('find', '[内容]  查找当前终端记录', (arg) => {
      reader.browse('search', arg)
      return ''
    })
    command('diff', '查看本次会话的审批差异', () => {
      reader.browse('diff')
      return ''
    })
    command('queue', '列出等待中的任务', () => queue.list())
    command('detach', '清空下次提问的附件、摘要与命令结果', () => {
      pending.clear()
      return '已清空待发送内容'
    })
    command('attach', '相对路径  附加工作区图片', (path) =>
      pending.attach(options.root, signal(), path),
    )
    command('paste-image', '从系统剪贴板附加图片', () => pending.attach(options.root, signal()))
    command('drop', '序号 | all  删除等待中的任务', (arg) => queue.remove(arg))
    command('pause', '当前任务完成后暂停队列', () => {
      queue.pause()
      return queue.count ? '队列已暂停' : '队列为空'
    })
    function resumeQueue() {
      queue.resume(dialog.name)
      return queue.count ? '队列已恢复' : '队列为空'
    }
    command('continue', '恢复暂停的队列', resumeQueue)
    command('resume', '恢复会话，Classic 键位下有队列时恢复队列', () => {
      if (queue.count && prefs.profile === 'classic') return resumeQueue()
      if (queue.count) throw Error('队列尚有任务，请先 /continue 或 /drop all')
      resume()
      return ''
    })
    command('compact', '[关注点]  压缩旧问答，包括一次模型摘要请求', async (instructions) => {
      const result = await ctx.agent.compact(dialog.name, {
        instructions,
        signal: signal(),
        mask,
      })
      account(result)
      return (
        '摘要至第 ' +
        result.revision +
        ' 轮 · ' +
        (result.method === 'local' ? '本地提取' : '模型摘要') +
        '\n' +
        result.text
      )
    })
    command('retry', '恢复上次失败的输入，确认后发送', () => {
      if (!retry()) throw Error('没有需要恢复的任务')
      return '已恢复上次任务及纠偏 · 请重新附加所需图片或命令结果，检查后发送'
    })
    command('keys', '快捷键与输入说明', prefs.help)
    command('hotkeys', '查看当前生效的快捷键', prefs.help)
    const save = options.resources ? () => options.resources!.save(prefs.snapshot()) : undefined
    command('settings', '[save]  自定义终端设置', (arg) => {
      if (arg === 'save' && save) return save()
      if (arg) throw Error('使用 /settings 打开设置')
      return prefs.open(save)
    })
    command('editor', '在外部编辑器中编辑输入', () => edit(signal()))
    command('quit', '退出终端', () => '')
    command('clear', '清空当前屏幕，保留会话', () => {
      clear()
      return '已清屏 · /log 查看最近对话'
    })
    command('copy', '请求终端复制上次回复', () => {
      const answer = sessions.history(dialog.name).at(-1)?.answer
      if (!answer) throw Error('当前会话没有已完成的回复')
      const text = mask(answer)
      return copy(text)
    })
    command('status', '任务统计、上下文与当前权限', () =>
      [
        '任务统计 · 本次打开以来成功完成的任务',
        '模型 · ' + selection.model + '   权限 · ' + options.access,
        '会话 · ' + dialog.name + '   工作区 · ' + options.root,
        `${totals.tasks} 个任务 · ${totals.steps} 步 · 上下文上限 ${options.contextTokens ?? 32000}`,
        describe(totals),
      ].join('\n'),
    )
    cleanups.push(registerLearning(ctx, ctx.ui, options.root, signal))
    cleanups.push(
      registerSharing(ctx, {
        approve,
        signal,
        mask,
        report: options.resources?.report,
        token: process.env.AICODE_GIST_TOKEN,
      }),
    )
    cleanups.push(
      registerResources(ctx, ctx.ui, prefs, options.resources, signal, pending.selectSkill),
    )
  }

  return {
    get model() {
      return selection.model
    },
    record,
    register: registerCommands,
    dispose() {
      for (const dispose of cleanups.reverse()) dispose()
    },
  }
}
