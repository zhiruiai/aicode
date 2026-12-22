import type { Context } from 'cordis'
import type { TuiOptions } from './index.ts'
import type { TerminalUI } from './ui.ts'
import { officialProviders, windowsCredentials } from '../model/credentials.ts'

function credentialOption(arg: string, flag: string) {
  const enabled = arg === flag || arg.endsWith(' ' + flag)
  return { target: enabled ? arg.slice(0, -flag.length).trim() : arg, enabled }
}

export function models(
  ctx: Context,
  ui: Pick<TerminalUI, 'select' | 'input'> & Partial<Pick<TerminalUI, 'custom'>>,
  options: TuiOptions,
  signal?: () => AbortSignal,
  copy?: (text: string) => string,
  vault: Pick<ReturnType<typeof windowsCredentials>, 'save' | 'remove'> = windowsCredentials(),
) {
  const controls = options.models
  let legacy = options.model
  const cleanups: Array<() => void> = []
  const add = (...args: Parameters<typeof ctx.dialog.add>) => cleanups.push(ctx.dialog.add(...args))
  function label() {
    if (!controls) return legacy
    const { current, thinking } = controls.snapshot()
    return current ? current + (thinking === 'default' ? '' : ' · ' + thinking) : '未选择'
  }
  function register() {
    add('model', '[提供商/模型 | next | previous | default]  搜索并切换模型', async (arg) => {
      if (!controls) {
        if (arg) {
          if (!options.switchModel) throw Error('当前宿主未开启模型切换')
          legacy = options.switchModel(arg === 'default' ? '' : arg)
        }
        return '模型 · ' + legacy
      }
      if (!arg) {
        const { current, available } = controls.snapshot()
        const labels = available.map((id) => (id === current ? '✓ ' + id : id))
        const i = await ui.select('选择模型', [...labels, '输入模型名称…'])
        if (i === undefined) return ''
        arg = available[i] ?? (await ui.input('模型名称 · 可使用 提供商/模型'))?.trim() ?? ''
        if (!arg) return ''
      }
      if (arg === 'next' || arg === 'previous') controls.cycle(arg === 'next' ? 1 : -1)
      else controls.select(arg === 'default' ? '' : arg)
      return '模型 · ' + label()
    })
    if (!controls) return
    add(
      'llama',
      '[list | use 名称 | load 名称 | unload 名称]  管理本地 llama.cpp 模型',
      async (arg) => {
        const { llama } = controls
        const task = signal?.()
        let op: string | undefined
        let name: string | undefined
        if (arg && arg !== 'list') {
          const match = /^(use|load|unload)\s+(.+)$/u.exec(arg)
          op = match?.[1]
          name = match?.[2]
        } else {
          const entries = await llama.list(task)
          if (!entries.length) return 'llama.cpp 暂无模型'
          const labels = entries.map(({ id, status }) => id + ' · ' + status)
          if (arg === 'list') return labels.join('\n')
          const i = await ui.select('本地 llama.cpp 模型', labels)
          if (i === undefined) return ''
          const entry = entries[i]!
          name = entry.id
          if (entry.status === 'unloaded') {
            if ((await ui.select(name, ['取消', '加载模型'])) !== 1) return ''
            op = 'load'
          } else if (entry.status === 'loaded' || entry.status === 'sleeping') {
            const action = await ui.select(name, ['使用模型', '卸载模型'])
            if (action === undefined) return ''
            op = action === 0 ? 'use' : 'unload'
          } else return labels[i]!
        }
        if (!name || (op !== 'use' && op !== 'load' && op !== 'unload'))
          throw Error('/llama list | use 名称 | load 名称 | unload 名称')
        await llama.run(op, name, task)
        if (op === 'use') return '模型 · ' + label()
        return '已请求' + (op === 'load' ? '加载' : '卸载') + ' · ' + name
      },
    )
    add('scoped-models', '[模型列表 | all]  设置轮换顺序（逗号分隔）', async (arg) => {
      const { scope } = controls.snapshot()
      const input =
        arg || (await ui.input('轮换模型 · 逗号分隔，留空使用全部', { initial: scope.join(', ') }))
      if (input === undefined) return ''
      const value = input.trim()
      controls.scope(!value || value === 'all' ? [] : value.split(/[,\s]+/))
      return '轮换模型 · ' + (controls.snapshot().scope.join(' → ') || '全部')
    })
    add('thinking', '[强度 | next | default]  切换推理强度', async (arg) => {
      const { levels, thinking } = controls.snapshot()
      if (!levels.length) throw Error('请先选择模型')
      if (!arg) {
        const i = await ui.select(
          '推理强度',
          levels.map((v) => (v === thinking ? '✓ ' + v : v)),
        )
        if (i === undefined) return ''
        arg = levels[i]!
      }
      controls.think(arg === 'next' ? levels[(levels.indexOf(thinking) + 1) % levels.length]! : arg)
      return '推理强度 · ' + controls.snapshot().thinking
    })
    async function choose(target: string, providers: readonly string[], title: string) {
      if (!providers.length) throw Error('没有已配置的提供商')
      if (!target) {
        const index = await ui.select(title, providers)
        if (index === undefined) return
        target = providers[index]!
      }
      if (!providers.includes(target)) throw Error('只接受提供商名，请勿在命令中输入密钥')
      return target
    }
    async function authorize(save: boolean) {
      if (!ui.custom || !controls) throw Error('当前终端不支持 OAuth 面板')
      const auth = controls.openRouterAuth()
      const task = signal?.()
      let hint = copy ? 'C 复制链接 · Enter 输入授权码' : 'Enter 输入授权码'
      const result = await ui.custom({
        title: 'OpenRouter OAuth · ' + (save ? 'Windows 加密保存' : '仅本次运行'),
        render(columns) {
          const lines = ['在浏览器中打开下方地址，确认账户与费用限额。']
          const width = Math.max(1, columns - 1)
          for (let i = 0; i < auth.url.length; i += width) lines.push(auth.url.slice(i, i + width))
          return [...lines, hint]
        },
        key(key) {
          if (key.name === 'c' && !key.ctrl && copy) hint = copy(auth.url) + ' · Enter 输入授权码'
          return key.name === 'return' || key.name === 'enter' ? 'next' : undefined
        },
      })
      if (result !== 'next') return undefined
      const code = await ui.input('OpenRouter · 一次性授权码（不回显）', { secret: true })
      return code ? auth.exchange(code, task) : undefined
    }
    add(
      'login',
      '[提供商] [--oauth] [--save]  登录，OpenRouter 支持 OAuth，默认仅内存',
      async (arg) => {
        const { target: input, enabled: save } = credentialOption(arg, '--save')
        const { target, enabled: oauth } = credentialOption(input, '--oauth')
        const gateways = controls.loginTargets()
        const provider = await choose(
          target,
          oauth
            ? ['openrouter']
            : save
              ? officialProviders
              : [...officialProviders, ...gateways.keys()],
          '选择提供商',
        )
        if (!provider) return ''
        const key = oauth
          ? await authorize(save)
          : await ui.input(
              (gateways.get(provider) ?? provider) +
                ' · API 密钥（' +
                (save ? 'Windows 加密保存' : '仅内存') +
                '，不回显）',
              { secret: true },
            )
        if (!key) return ''
        controls.login(provider, key)
        const message =
          '已切换模型 · ' + label() + (oauth ? ' · OpenRouter 已授权' : ' · 密钥尚未联网验证')
        if (!save) return message
        try {
          await vault.save(provider, key)
        } catch {
          return message + ' · Windows DPAPI 不可用或写入失败，未保存新密钥，仅本次生效'
        }
        return message + ' · 已使用 Windows DPAPI 加密保存'
      },
    )
    add('logout', '[提供商] [--forget]  停用提供商，可选删除已保存密钥', async (arg) => {
      const { target, enabled: forget } = credentialOption(arg, '--forget')
      const provider = await choose(
        target,
        forget ? officialProviders : controls.snapshot().providers,
        forget ? '删除已保存密钥并停用' : '停用提供商',
      )
      if (!provider) return ''
      controls.logout(provider)
      const message = '已停用 · ' + provider + ' · 模型 · ' + label()
      if (!forget) return message
      try {
        await vault.remove(provider)
      } catch {
        throw Error(message + ' · 删除已保存密钥失败')
      }
      return message + ' · 已清除本机保存的密钥'
    })
  }
  return {
    get model() {
      return label()
    },
    register,
    dispose() {
      for (const undo of cleanups.splice(0).reverse()) undo()
    },
  }
}
