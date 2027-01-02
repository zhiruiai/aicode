#!/usr/bin/env node
import { dirname, join } from 'node:path'
import { once } from 'node:events'
import { piped } from './cli/input.ts'
import {
  command,
  config,
  help,
  number,
  parse,
  rsiPlugin,
  toolFilter,
  verifyCommand,
  workspace,
} from './cli/options.ts'
import { manage } from './cli/manage.ts'
import { printable, terminal } from './plugins/terminal.ts'
import { redactor } from './plugins/redaction.ts'
import { errorText, terminalContext } from './shared.ts'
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
  for (const key of ['provider', 'model', 'thinking'] as const) {
    if (v[key] === undefined) continue
    if (v.setup || !v[key].trim()) throw Error('Expected a nonempty --' + key + ' without --setup')
    process.env['AICODE_' + key.toUpperCase()] = v[key]
  }
  if ([v.session !== undefined, v.continue, v.resume, v.acp].filter(Boolean).length > 1)
    throw Error('Choose one of --session, --continue, --resume or --acp')
  if (v.resume) v.tui = true
  const persistent = !!(v.session || v.continue || v.resume)
  const selectTool = toolFilter(v)
  if (v['acp-fork-from'] !== undefined && (!v.acp || !v['acp-history']))
    throw Error('--acp-fork-from requires --acp --acp-history')
  const { root, path, id } = workspace(v.root)
  if (v.package !== undefined)
    return console.log(
      JSON.stringify(
        await (await import('./cli/packages.ts')).managePackages(v, positionals, root),
      ),
    )
  v['max-output'] ??= process.env.AICODE_MAX_OUTPUT
  if (await manage(v, root, path, positionals)) return
  const protocol = v.acp || v.rpc
  const browser = v.web || v.desktop
  if ([v.rpc, v.acp, v.web, v.desktop, v.tui, v.plain, v.json, v.print].filter(Boolean).length > 1)
    throw Error('Choose one interface')
  if ((protocol || browser) && positionals.length)
    throw Error('The selected interface cannot take a task argument')
  if (!v.acp && Object.entries(v).some(([name, value]) => name.startsWith('acp-') && value))
    throw Error('Editor options require --acp')
  const processes = v['session-processes'] ? 'session' : v.processes
  if (v['acp-terminal'] && (!v.exec || processes || v.pty !== undefined))
    throw Error('--acp-terminal requires --exec and excludes --processes and --pty')
  const chat = !positionals.length && !!process.stdin.isTTY && !protocol && !browser
  if (v.print && chat) throw Error('--print requires a task or piped input')
  const capable = chat && !!process.stdout.isTTY && (v.tui || process.env.TERM !== 'dumb')
  const screen = capable && !v.plain
  if (v.tui && (!capable || v.plain)) throw Error('--tui needs an interactive terminal')
  if (v.plain && !chat) throw Error('--plain needs interactive input')
  if (v.json && chat) throw Error('--json requires a task or piped input')
  if (v.exec && (v.sandbox !== undefined || v.allow))
    throw Error('Choose --exec or restricted execution with --allow / --sandbox')
  if (v.session !== undefined && !v.session.trim()) throw Error('Expected a non-empty session name')
  const rsi = await rsiPlugin(v)
  const { createHarness } = await import('./preset.ts')
  const { modelInfo, modelFromEnv, switchableModelFromEnv, withStoredCredential } =
    await import('./plugins/model/index.ts')
  const selector = screen
    ? await (await import('./cli/setup.ts')).terminalModel(v.setup)
    : undefined
  const selection = selector ?? (v.rpc ? switchableModelFromEnv() : undefined)
  const modelEnv = v.acp ? await withStoredCredential(process.env) : process.env
  const editorModels = v['acp-models']
    ? (await import('./plugins/acp/models.ts')).acpModels(modelEnv)
    : undefined
  const model = editorModels?.model ?? selection?.model ?? modelFromEnv(modelEnv)
  const fixed = selection ? undefined : modelInfo(modelEnv)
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
    rsi ? 'RSI' : '',
    v.engram ? '项目记忆' : '',
  ]
    .filter(Boolean)
    .join(' + ')
  const contextTokens = number(v.context, 'context')
  const display = {
    root,
    access,
    model: selection?.initial ?? fixed!.model,
    persistent,
    contextTokens,
  }
  const bridge = v.acp
    ? (await import('./plugins/acp/index.ts')).acp({
        root,
        persistent: v['acp-history'],
        workspaceId: v['acp-history'] ? id : undefined,
        forkFrom:
          v['acp-fork-from'] === undefined
            ? undefined
            : (await import('./cli/acp-fork.ts')).workspaceFork(v['acp-fork-from']),
        models: editorModels,
        ignoreMcp: v['acp-ignore-mcp'],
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
          resume: v.resume,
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
  const pi = v.mode
    ? (await import('./plugins/pi/rpc.ts')).piRpc(contextTokens, {
        root,
        write: v.write,
        exec: v.exec,
      })
    : undefined
  const dialog =
    chat || browser ? (await import('./plugins/console.ts')).interactive(v.session) : undefined
  const approvals = local ?? ui ?? line
  const basic = terminal(!!v.json, v.print)
  const allow = v.allow?.map(command)
  const plugins = protocol
    ? []
    : dialog
      ? [dialog, local?.plugin ?? ui?.plugin ?? basic.plugin]
      : [basic.plugin]
  if (rsi) plugins.push(rsi)
  if (v.engram !== undefined)
    plugins.push(
      (await import('./plugins/engram.ts')).engram(
        v.engram,
        join(dirname(path), 'memory', id),
        selector?.filter().mask ?? redactor(modelEnv).mask,
        v['rsi-memory'] ? root : undefined,
      ),
    )
  if (screen || v['acp-grants']) {
    const { approvalGrants } = await import('./plugins/grants.ts')
    plugins.push(await approvalGrants(root, dirname(path), allow))
  }
  if (v.codemode !== undefined)
    plugins.push((await import('./plugins/codemode.ts')).codemode(v.codemode, root))
  if (v['pi-extension'])
    plugins.push(
      (await import('./plugins/pi/extensions.ts')).piExtensions(
        root,
        v['pi-extension'],
        pi?.ui ?? (ui ? 'tui' : undefined),
        selection?.models,
      ),
    )
  const ctx = await createHarness({
    root,
    model,
    modelName: fixed ? fixed.provider + '/' + fixed.model : selection!.models.snapshot().current,
    instructions: v.instructions,
    contracts: v.contract,
    code: v.code,
    checkCode: v['check-code'],
    focus: v['focus-shared'] ? 'shared' : v.focus,
    repoMap: v['repo-map'],
    testFirst: v['test-first'],
    tasks: v.tasks,
    taskNotes: v['task-notes'],
    recall: v.recall,
    team: v.team,
    snapshots: v.snapshots,
    allow,
    sandbox: v.sandbox,
    mcp,
    lsp: v.lsp
      ? (await import('./plugins/lsp/index.ts')).lspConfig.parse(await config(v.lsp))
      : undefined,
    write: v.write,
    selectTool,
    verify: v.verify === undefined ? undefined : verifyCommand(v.verify),
    exec: v.exec,
    processes,
    pty: v.pty,
    executeCommand: bridge?.executeCommand,
    learn,
    approveFile: approvals?.approveFile,
    approveTool:
      bridge?.approveTool ??
      pi?.approveTool ??
      (approvals
        ? async (call, signal) => {
            // Built-in actions have a richer prompt after version/argv validation.
            if (
              ['run', 'write', 'edit', 'rename'].includes(call.name) ||
              ((processes || v.pty !== undefined) && call.name === 'manageProcess')
            )
              return true
            if (ui) return ui.approveTool(call, signal)
            return approvals.approveCommand(['plugin:' + call.name, call.arguments], signal)
          }
        : undefined),
    approveCommand: approvals?.approveCommand,
    temporarySessions: !persistent && !v['acp-history'],
    databasePath: v['acp-history']
      ? path + '.acp'
      : persistent || v.snapshots || learn
        ? path
        : undefined,
    contextTokens,
    modelSummary: v['model-summary'],
    steps: number(v.steps, 'steps'),
    budget: number(v.budget, 'budget'),
    maxOutput: number(v['max-output'], 'max-output'),
    timeoutMs: v.timeout === undefined ? undefined : Number(v.timeout) * 1000,
    extensions: { plugins: v.plugin, skills: v.skills, catalog: v.catalog },
    plugins,
  })
  const cancel = new AbortController()
  const stop = () => cancel.abort()
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  async function run(
    prompt: string,
    session?: string,
    signal = cancel.signal,
    recoveryPrompt?: string,
  ) {
    basic.done(await ctx.agent.run(prompt, { signal, session, recoveryPrompt }))
  }
  try {
    if (v.continue) {
      v.session = ctx.sessions.latest()
      if (!v.session) throw Error('No saved session in this workspace. Start with --session NAME.')
      if (dialog) ctx.dialog.open(v.session)
    }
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
      const serve = pi?.run ?? (await import('./plugins/rpc.ts')).serveRpc
      return await serve(
        ctx,
        process.stdin,
        process.stdout,
        cancel.signal,
        v.session,
        selection!.models,
      )
    }
    if (ui) return await ui.run(cancel.signal)
    if (line) return await line.run(ctx, cancel.signal, run)
    const prompt = positionals.join(' ')
    const input =
      !positionals.length || (v.print && !process.stdin.isTTY)
        ? await piped(process.stdin, cancel.signal)
        : ''
    await run(
      prompt ? terminalContext(input, prompt) : input,
      v.session,
      cancel.signal,
      prompt || undefined,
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
