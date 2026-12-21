import { join, relative, isAbsolute } from 'node:path'
import { commandPreview } from './terminal.ts'
import { provide } from '../core/index.ts'
import { components } from './workspace/files.ts'
import { checkedDirectory, optional, read, workspaceSettings } from './workspace/settings.ts'

export type Scope = 'files' | 'search' | `argv:${string}`
const scopeName = (scope: Scope): string =>
  scope === 'files'
    ? '新建和编辑普通文件'
    : scope === 'search'
      ? '向 Exa 发送搜索词'
      : '执行相同命令和参数'

export function fileScope(path: unknown): Scope | undefined {
  if (typeof path !== 'string') return
  const parts = components(path)
  return parts.length && !parts.some((part) => part.startsWith('.')) ? 'files' : undefined
}

declare module 'cordis' {
  interface Context {
    grants: () => Grants
  }
}

interface Choice {
  scope: Scope
  id: 'allow-session' | 'allow-workspace'
  name: string
}

export type Grants = ReturnType<Awaited<ReturnType<typeof policy>>>

async function policy(root: string, account: string, commands: readonly string[][]) {
  const { id, checkRoot, persist } = await workspaceSettings(root, account)
  const path = join(account, id + '.file-trust')
  const canPersist = [relative(account, root), relative(root, account)].every(
    (dir) => isAbsolute(dir) || dir.split(/[\\/]/)[0] === '..',
  )
  const allowed = new Map(commands.map((argv) => [JSON.stringify(argv), argv]))
  function command(argv: readonly string[]): Scope | undefined {
    const key = JSON.stringify(argv)
    return allowed.has(key) ? `argv:${key}` : undefined
  }

  function choices(scope: Scope, label = scopeName(scope)): Choice[] {
    const values: Choice[] = [{ scope, id: 'allow-session', name: '本次会话允许' + label }]
    if (scope === 'files' && canPersist)
      values.push({ scope, id: 'allow-workspace', name: '始终允许此工作区新建和编辑普通文件' })
    return values
  }

  async function trusted() {
    if (!canPersist) return false
    try {
      await optional(() => checkedDirectory(account))
      return (await optional(() => read(path, 128))) === id
    } catch {
      // Unreadable state must not suppress the one-time approval prompt.
      return undefined
    }
  }

  // Each live session owns its own grants. Workspace revocation is visible across processes.
  return () => {
    const session = new Set<Scope>()
    return {
      command,
      choices,
      commandChoices: () =>
        [...allowed].flatMap(([key, argv]) =>
          choices(`argv:${key}`, '执行 ' + commandPreview(argv)),
        ),
      clear: () => session.clear(),
      async permits(scope: Scope) {
        if (!session.has(scope) && scope !== 'files') return false
        await checkRoot()
        return session.has(scope) || (scope === 'files' && !!(await trusted()))
      },
      async grant({ scope, id: choice }: Choice, signal: AbortSignal) {
        await checkRoot()
        signal.throwIfAborted()
        if (choice === 'allow-workspace') {
          if (scope !== 'files' || !canPersist) throw Error('Only workspace files can be trusted')
          await persist(path, id, signal)
        } else session.add(scope)
      },
      async manage(action: string, signal: AbortSignal) {
        if (action === 'session' || action === 'reset') session.clear()
        await checkRoot()
        if (action === 'reset' && canPersist) await persist(path, 'deny', signal)
        const current = [...session].filter((scope) => !scope.startsWith('argv:')).map(scopeName)
        if (session.size > current.length)
          current.push(session.size - current.length + ' 条白名单命令')
        const files = await trusted()
        return [
          '本次会话免确认：' + (current.join('、') || '无'),
          '当前工作区：' +
            (files === undefined
              ? '授权记录不可用，按次确认'
              : files
                ? '已信任普通文件修改'
                : '未授予持久权限'),
          '/permissions session 撤销本次会话授权，/permissions reset 同时撤销工作区信任。',
        ].join('\n')
      },
    }
  }
}

export async function approvalGrants(
  root: string,
  account: string,
  commands: readonly string[][] = [],
) {
  return provide('grants', await policy(root, account, commands))
}
