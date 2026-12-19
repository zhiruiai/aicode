#!/usr/bin/env node
import { dirname } from 'node:path'
import { once } from 'node:events'
import { piped } from './cli/input.ts'
import { command, config, help, number, parse, workspace } from './cli/options.ts'
import { manage } from './cli/manage.ts'
import { printable, terminal } from './plugins/terminal.ts'
import { errorText } from './shared.ts'
import { version } from './version.ts'

async function main() {
  const { v, positionals } = parse()
  if (v.setup) {
    if (v.help || v.version || positionals.length || !process.stdin.isTTY || !process.stdout.isTTY)
      throw Error('--setup requires an interactive TUI without a task')
    v.tui = true
  }
  if (v.help) return console.log(help)
  if (v.version) return console.log(version)
  const { root, path } = workspace(v.root)
  if (v.package !== undefined)
    return console.log(
      JSON.stringify(
        await (await import('./cli/packages.ts')).managePackages(v, positionals, root),
      ),
    )
  if (await manage(v, root, path, positionals)) return
  const protocol = v.acp || v.rpc
  const browser = v.web || v.desktop
  if ([v.rpc, v.acp, v.web, v.desktop, v.tui, v.plain, v.json].filter(Boolean).length > 1)
    throw Error('Choose one interface')
  if ((protocol || browser) && positionals.length)
    throw Error('The selected interface cannot take a task argument')
  if (v.acp && v.session !== undefined) throw Error('--acp uses client-managed sessions')
  if (!v.acp && (v['acp-history'] || v['acp-terminal'] || v['acp-files'] || v['acp-audio']))
    throw Error('Editor options require --acp')
  const processes = v['session-processes'] ? 'session' : v.processes
  if (v['acp-terminal'] && (!v.exec || processes || v.pty !== undefined))
    throw Error('--acp-terminal requires --exec and excludes --processes and --pty')
  const chat = !positionals.length && !!process.stdin.isTTY && !protocol && !browser
  const capable = chat && !!process.stdout.isTTY && (v.tui || process.env.TERM !== 'dumb')
  const screen = capable && !v.plain
  if (v.tui && (!capable || v.plain)) throw Error('--tui needs an interactive terminal')
  if (v.plain && !chat) throw Error('--plain needs interactive input')
  if (v.json && chat) throw Error('--json requires a task or piped input')
  if (v.exec && (v.sandbox !== undefined || v.allow))
    throw Error('Choose --exec or restricted execution with --allow / --sandbox')
  if (v.session !== undefined && !v.session.trim()) throw Error('Expected a non-empty session name')
  const { createHarness } = await import('./preset.ts')
  const { modelInfo, modelFromEnv } = await import('./plugins/model/index.ts')
  const selector = screen
    ? await (await import('./cli/setup.ts')).terminalModel(v.setup)
    : undefined
  const model = selector?.model ?? modelFromEnv()
  const learn = !v['no-learn'] && !!(v.exec || v.verify || v.sandbox || v.allow)
  const mcp = await Promise.all(
    (v.mcp ?? []).map(async (file) => {
      const { mcpConfig } = await import('./plugins/mcp/index.ts')
      return mcpConfig.parse(await config(file))
    }),
  )
  const access = [
    v.write ? '可写' : '只读',
    v.exec ? '宿主执行' : v.sandbox ? '容器' : v.allow ? '白名单' : '',
    v.verify ? '自动验证' : '',
    v['test-first'] ? '先测后改' : '',
  ]
    .filter(Boolean)
    .join(' + ')
  const contextTokens = number(v.context, 'context')
  const display = {
    root,
    access,
    model: selector?.initial ?? modelInfo().model,
    persistent: !!v.session,
    contextTokens,
  }
  const bridge = v.acp
    ? (await import('./plugins/acp/index.ts')).acp({
        root,
        persistent: v['acp-history'],
        terminal: v['acp-terminal'],
        files: v['acp-files'],
        audio: v['acp-audio'],
      })
    : undefined
  const local = browser ? (await import('./plugins/web/index.ts')).web(display) : undefined
  const terminalUI = selector ? await import('./plugins/tui/index.ts') : undefined
  const resources = terminalUI
    ? await (
        await import('./cli/resources.ts')
      ).terminalResources(root, dirname(path), v['tui-config'], v.instructions)
    : undefined
  const ui =
    selector && terminalUI
      ? terminalUI.tui({
          ...display,
          preferences: resources?.initial.preferences,
          resources,
          switchModel: selector.switchModel,
          models: selector.models,
          editExternally: async (text, signal) =>
            (await import('./cli/editor.ts')).externalEditor(text, signal),
          filter: selector.filter,
        })
      : undefined
  const line = chat && !ui ? (await import('./cli/plain.ts')).plain() : undefined
  const dialog =
    chat || browser ? (await import('./plugins/console.ts')).interactive(v.session) : undefined
  const approvals = local ?? ui ?? line
  const basic = terminal(!!v.json)
  const ctx = await createHarness({
    root,
    model,
    modelName: display.model,
    instructions: v.instructions,
    contracts: v.contract,
    code: v.code,
    checkCode: v['check-code'],
    focus: v.focus,
    repoMap: v['repo-map'],
    testFirst: v['test-first'],
    tasks: v.tasks,
    taskNotes: v['task-notes'],
    recall: v.recall,
    team: v.team,
    snapshots: v.snapshots,
    allow: v.allow?.map(command),
    sandbox: v.sandbox,
    mcp,
    lsp: v.lsp
      ? (await import('./plugins/lsp/index.ts')).lspConfig.parse(await config(v.lsp))
      : undefined,
    write: v.write,
    verify: v.verify === undefined ? undefined : command(v.verify),
    exec: v.exec,
    processes,
    pty: v.pty,
    executeCommand: bridge?.executeCommand,
    learn,
    approveFile: approvals?.approveFile,
    approveTool:
      bridge?.approveTool ??
      (approvals
        ? async (call, signal) => {
            // Built-in actions have a richer prompt after version/argv validation.
            if (
              ['run', 'write', 'edit', 'rename'].includes(call.name) ||
              ((processes || v.pty !== undefined) && call.name === 'manageProcess')
            )
              return true
            return approvals.approveCommand(['plugin:' + call.name, call.arguments], signal)
          }
        : undefined),
    approveCommand: approvals?.approveCommand,
    temporarySessions: !v.session && !v['acp-history'],
    databasePath: v['acp-history']
      ? path + '.acp'
      : v.session || v.snapshots || learn
        ? path
        : undefined,
    contextTokens,
    steps: number(v.steps, 'steps'),
    budget: number(v.budget, 'budget'),
    maxOutput: number(v['max-output'], 'max-output'),
    timeoutMs: v.timeout === undefined ? undefined : Number(v.timeout) * 1000,
    extensions: { plugins: v.plugin, skills: v.skills, catalog: v.catalog },
    plugins: protocol
      ? []
      : dialog
        ? [dialog, local?.plugin ?? ui?.plugin ?? basic.plugin]
        : [basic.plugin],
  })
  const cancel = new AbortController()
  const stop = () => cancel.abort()
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  async function run(prompt: string, session?: string, signal = cancel.signal) {
    basic.done(await ctx.agent.run(prompt, { signal, session }))
  }
  try {
    for (const name of v.install ?? []) await ctx.extensions.install(name)
    if (bridge) return await bridge.run(ctx, process.stdin, process.stdout, cancel.signal)
    if (local) {
      const url = await local.listen()
      if (v.desktop) return await (await import('./cli/desktop.ts')).desktop(url, cancel.signal)
      process.stderr.write('AICode · ' + url + '\n')
      if (!cancel.signal.aborted) await once(cancel.signal, 'abort')
      return
    }
    if (v.rpc) {
      const { serveRpc } = await import('./plugins/rpc.ts')
      return await serveRpc(ctx, process.stdin, process.stdout, cancel.signal, v.session)
    }
    if (ui) return await ui.run(cancel.signal)
    if (line) return await line.run(ctx, cancel.signal, run)
    await run(
      positionals.length ? positionals.join(' ') : await piped(process.stdin, cancel.signal),
      v.session,
    )
  } finally {
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
    await ctx.fiber.dispose()
  }
}

main().catch((error: unknown) => {
  const message = errorText(error)
  if (process.argv.includes('--json')) console.log(JSON.stringify({ type: 'error', message }))
  else console.error('aicode: ' + printable(message))
  process.exitCode = error instanceof Error && error.name === 'AbortError' ? 130 : 1
})
