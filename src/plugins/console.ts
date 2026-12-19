import type { Plugin } from '../core/index.ts'

type Handler = (arg: string) => string | Promise<string>
interface Dialog {
  readonly name: string
  open(name: string): void
  add(name: string, help: string, run: Handler): () => void
  commands(): string[]
  describe(name: string): string
  command(line: string): Promise<string>
}

declare module 'cordis' {
  interface Context {
    dialog: Dialog
  }
  interface Events {
    'dialog/reload'(): Promise<string> | undefined
    'resources/prepare'(stages: Array<() => void>): Promise<void>
    'dialog/fork'(): Promise<string> | undefined
  }
}

function required(value: string) {
  if (!value) throw Error('请提供参数，输入 /help 查看格式')
  return value
}

export function interactive(initial?: string): Plugin {
  return {
    name: 'interactive',
    inject: ['sessions', 'tools'],
    apply(ctx) {
      let current = initial ?? crypto.randomUUID()
      const registry = new Map<string, { help: string; run: Handler }>()
      const dialog: Dialog = {
        get name() {
          return current
        },
        open(name) {
          if (!ctx.sessions.has(required(name))) throw Error('没有该会话')
          current = name
        },
        add(name, help, run) {
          if (
            !/^(?:[a-z][\w-]*|skill:[\w-]{1,64})$/.test(name) ||
            registry.has(name) ||
            name === 'exit'
          )
            throw Error('Invalid or duplicate command: ' + name)
          const entry = { help, run }
          registry.set(name, entry)
          return () => {
            if (registry.get(name) === entry) registry.delete(name)
          }
        },
        commands: () => [...registry.keys(), 'exit'].map((name) => '/' + name),
        describe: (name) =>
          name === '/exit' ? '退出' : (registry.get(name.replace(/^\//, ''))?.help ?? ''),
        async command(line) {
          const match = /^\/(\S+)(?:\s+([\s\S]+))?$/.exec(line.trim())
          const item = registry.get(match?.[1] ?? '')
          if (!item) throw Error('未知命令。输入 /help 查看列表')
          return item.run(match?.[2] ?? '')
        },
      }
      const { add } = dialog
      const json = (v: unknown) => JSON.stringify(v, null, 2)
      add('help', '查看命令', () =>
        [...registry]
          .map(([k, v]) => '/' + k + '  ' + v.help)
          .concat('/exit  退出')
          .join('\n'),
      )
      add('tools', '列出当前可用的工具', () =>
        ctx.tools
          .specs()
          .map((t) => t.name)
          .join(' · '),
      )
      add('new', '[名称]  新建会话', (arg) => {
        if (arg && ctx.sessions.has(arg)) throw Error('该会话已存在，使用 /switch')
        current = arg || crypto.randomUUID()
        return '新会话 · ' + current
      })
      add(
        'sessions',
        '列出会话',
        () =>
          ctx.sessions
            .list()
            .map(({ name, turns }) => `${name === current ? '●' : '○'} ${name}  ·  ${turns} 轮`)
            .join('\n') || '尚无已完成的对话',
      )
      add('switch', '名称  恢复会话', (arg) => {
        dialog.open(arg)
        return '已切换 · ' + current + '\n' + log()
      })
      add('fork', '[名称]  从当前会话创建分支，不填名称时在 TUI 选择问题', (arg) => {
        if (!arg) {
          const pick = ctx.bail('dialog/fork')
          if (pick) return pick
        }
        ctx.sessions.fork(current, required(arg))
        current = arg
        return '已创建分支 · ' + current
      })
      const log = () =>
        ctx.sessions
          .history(current)
          .map((x) => `› ${x.prompt}\n${x.answer}`)
          .join('\n\n') || '当前会话为空'
      add('log', '显示最近 32 轮问答', log)
      const history = ctx.get('history')
      if (history) {
        add('history', '文件快照', () => json(history.list()))
        add('undo', '撤销最近一次文件改动', () => history.undo())
      }
      function extensions() {
        const api = ctx.get('extensions')
        if (!api) throw Error('启用 extensions 插件后可使用此命令')
        return api
      }
      add('plugins', '已加载的本地扩展', () => json(extensions().list()))
      add('catalog', '[关键词]  搜索插件目录', (arg) => json(extensions().catalog(arg)))
      add('install', '名称  装载已校验的目录插件', (arg) => extensions().install(required(arg)))
      add('load', '路径  加载可信本地插件', (arg) => extensions().load(required(arg)))
      add('reload', '[名称]  重载资源或指定插件', (arg) => {
        if (arg) return extensions().reload(arg)
        const reload = ctx.bail('dialog/reload')
        if (!reload) throw Error('此界面需使用 /reload 插件名')
        return reload
      })
      add('unload', '名称  卸载插件', async (arg) => {
        await extensions().unload(required(arg))
        return '已卸载 · ' + arg
      })
      ctx.provide('dialog', dialog)
    },
  }
}
