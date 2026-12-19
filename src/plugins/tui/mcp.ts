import type { Context } from 'cordis'
import type { McpControl } from '../mcp/index.ts'
import type { TerminalUI } from './ui.ts'

const labels = {
  enable: '启用',
  disable: '停用',
  reconnect: '重连',
  expose: '配置工具可见性',
  forget: '清除已保存的授权',
}

export function registerMcp(
  ctx: Context,
  ui: Pick<TerminalUI, 'select'> & Partial<Pick<TerminalUI, 'input' | 'notify'>>,
  signal?: () => AbortSignal,
  copy?: (text: string) => string,
) {
  return ctx.dialog.add('mcp', '管理已配置的 MCP 服务', async (arg) => {
    if (arg) throw Error('/mcp 仅能选择已有配置，不接受启动命令')
    const command = signal?.() ?? AbortSignal.timeout(300000)
    command.throwIfAborted()
    const servers: McpControl[] = []
    ctx.emit('mcp/list', servers)
    if (!servers.length) return '尚未配置 MCP 服务 · 启动时使用 --mcp 指定配置'
    const index = await ui.select(
      'MCP 服务',
      servers.map(
        (s) =>
          s.name +
          ' · ' +
          (s.enabled ? '已启用' : '已停用') +
          ' · ' +
          s.exposed.length +
          '/' +
          s.tools.length +
          ' 个工具' +
          (s.stale ? ' · 工具刷新失败，请重连' : '') +
          (s.endpoint ? ' · ' + s.endpoint : ''),
      ),
    )
    command.throwIfAborted()
    if (index === undefined) return ''
    const server = servers[index]!
    const saved = typeof server.auth === 'object' && server.auth.storage
    const actions = server.enabled
      ? (['reconnect', 'disable', 'expose'] as const)
      : saved
        ? (['enable', 'forget'] as const)
        : (['enable'] as const)
    const selected = await ui.select(
      server.name + ' · ' + (server.endpoint ?? server.tools.join(' · ')),
      actions.map((a) =>
        server.auth && a === 'enable'
          ? '登录并启用'
          : server.auth && a === 'disable'
            ? '退出登录并停用'
            : labels[a],
      ),
    )
    if (selected === undefined) return ''
    const action = actions[selected]!
    if (action === 'expose') {
      const i = await ui.select(
        '选择工具切换可见性 · 仅本次运行',
        server.tools.map((name) => (server.exposed.includes(name) ? '✓ ' : '○ ') + name),
      )
      if (i === undefined) return ''
      command.throwIfAborted()
      const name = server.tools[i]!
      return 'MCP · ' + name + (server.toggle(name) ? ' 已显示' : ' 已隐藏')
    }
    let credential: Parameters<McpControl['change']>[2]
    if (action === 'enable' && server.auth && server.endpoint) {
      if (server.auth === 'bearer') {
        if (!ui.input) throw Error('宿主不支持密钥输入')
        credential = await ui.input(server.endpoint + ' · 专用 Bearer 令牌（仅内存）', {
          secret: true,
        })
        if (!credential) return ''
      } else {
        if (!ui.notify) throw Error('宿主不支持 OAuth 授权提示')
        const accepted = await ui.select('授权给 ' + server.endpoint, [
          '取消',
          (saved ? '恢复或登录 · 系统凭据库保存刷新令牌 · ' : '在浏览器中登录 · ') +
            (server.auth.registrationEndpoint ? '动态注册 · ' : '') +
            new URL(server.auth.authorizationEndpoint).origin +
            (copy ? ' · 复制链接' : ''),
        ])
        if (accepted !== 1) return ''
        credential = (link) => {
          ui.notify!(
            '请在浏览器中打开以下地址完成登录 · Esc 取消\n' +
              link +
              (copy ? '\n' + copy(link) : ''),
          )
        }
      }
    }
    await server.change(action, command, credential)
    command.throwIfAborted()
    return 'MCP · ' + server.name + ' 已' + labels[action]
  })
}
