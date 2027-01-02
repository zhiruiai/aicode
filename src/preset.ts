import { realpathSync } from 'node:fs'
import type { Model } from './contracts.ts'
import { boot, type Plugin, provide } from './core/index.ts'
import { agent, type Limits } from './plugins/agent.ts'
import { codeIntelligence } from './plugins/code/index.ts'
import { commandPlugin, type CommandOptions } from './plugins/command.ts'
import { checkpoint, contextWindow, selectiveCheckpoint } from './plugins/context.ts'
import { projectLearning } from './plugins/evolution.ts'
import { extensions, type ExtensionOptions } from './plugins/extensions/index.ts'
import { history } from './plugins/history.ts'
import { languageServer, type LspOptions } from './plugins/lsp/index.ts'
import { mcp, type McpServer } from './plugins/mcp/index.ts'
import { database, sessionStore } from './plugins/state.ts'
import { recallTool } from './plugins/sessions/memory.ts'
import { taskJournal } from './plugins/tasks/index.ts'
import { team } from './plugins/team.ts'
import { permissions, register, toolkit, type ToolApproval } from './plugins/tools.ts'
import { verification } from './plugins/verification.ts'
import { workspaceTools, type FileApproval } from './plugins/workspace/index.ts'
import { projectInstructions } from './plugins/workspace/instructions.ts'

export interface HarnessOptions extends Limits, CommandOptions {
  root?: string
  instructions?: readonly string[]
  model: Model
  /** Default model identity for accounting, overridable per turn. */
  modelName?: string
  write?: boolean
  approveFile?: FileApproval
  approveTool?: ToolApproval
  /** Narrow the visible and executable tool set, including in delegated tasks. */
  selectTool?: (name: string) => boolean
  exec?: boolean
  verify?: readonly string[]
  concurrency?: number
  contextTokens?: number
  databasePath?: string
  temporarySessions?: boolean
  learn?: boolean
  team?: boolean
  tasks?: boolean
  /** Opt in to storing redacted progress notes and check failures in interrupted task drafts. */
  taskNotes?: boolean
  /** Session-local recall, with masked tool arguments and output. */
  recall?: boolean
  code?: boolean
  /** 'isolated' checks all compiler errors in a self-contained strict TS workspace. */
  checkCode?: boolean | 'isolated'
  /** Bundled TypeScript standard library for code tools, e.g. es5 or es2022. */
  codeLib?: string
  /** Attach named sources. 'shared' lets one file use the entire 8 KiB allowance. */
  focus?: boolean | 'shared'
  /** Attach a limited TS/JS map to the first request when no source path is named. */
  repoMap?: boolean
  testFirst?: boolean
  contracts?: readonly string[]
  snapshots?: boolean
  extensions?: ExtensionOptions
  mcp?: readonly McpServer[]
  lsp?: Omit<LspOptions, 'root'>
  plugins?: readonly Plugin[]
}

/** Return an editable composition for embedders that replace built-in plugins. */
export function codingPreset(options: HarnessOptions): Plugin[] {
  const root = realpathSync.native(options.root ?? process.cwd())
  const restricted = options.allow !== undefined || options.sandbox !== undefined
  if (options.processes === 'session' && options.verify)
    throw Error('--session-processes excludes --verify')
  if (
    (options.processes || options.pty !== undefined || options.executeCommand) &&
    (!options.exec || restricted)
  )
    throw new Error('Process controls and editor terminals require unrestricted --exec')
  if ((options.mcp?.length || options.lsp) && (!options.exec || restricted))
    throw new Error(
      'MCP and LSP require explicit --exec and cannot be combined with --allow or --sandbox',
    )
  if (options.testFirst && options.selectTool && !options.selectTool('type_cases'))
    throw new Error('--test-first requires type_cases. Include it in the tool selection.')
  const plugins: Plugin[] = [
    provide('model', options.model),
    database(options.databasePath),
    sessionStore(options.temporarySessions, options.recall),
    permissions({ write: options.write, exec: options.exec || restricted }),
    toolkit(options.concurrency, options.approveTool, options.selectTool),
    register('checkpoint', [options.recall ? selectiveCheckpoint : checkpoint]),
    contextWindow(options.contextTokens),
    agent(options, options.modelName),
  ]
  if (options.recall) plugins.push(register('recall', (ctx) => [recallTool(ctx)], 'memory'))
  if (options.instructions?.length) plugins.push(projectInstructions(root, options.instructions))
  if (options.tasks || options.taskNotes)
    plugins.push(taskJournal(root, options.temporarySessions, options.taskNotes))
  if (options.snapshots) plugins.push(history(root))
  plugins.push(
    register(
      'workspace',
      (ctx) =>
        workspaceTools(
          root,
          options.snapshots ? ctx.history : undefined,
          options.approveFile,
          ctx,
          options.focus,
          options.checkCode && (!options.selectTool || options.selectTool('code')),
        ),
      ...(options.snapshots ? ['history'] : []),
      ...(options.focus ? ['window'] : []),
    ),
  )
  if (
    options.code ||
    options.repoMap ||
    options.checkCode ||
    options.testFirst ||
    options.contracts?.length
  )
    plugins.push(
      codeIntelligence(root, {
        codeLib: options.codeLib,
        verify: options.checkCode,
        repoMap: options.repoMap,
        testFirst: options.testFirst,
        contracts: options.contracts,
      }),
    )
  if (options.team)
    plugins.push(
      team(root, (root, model, write) =>
        createHarness({
          root,
          model,
          write,
          selectTool: options.selectTool,
          learn: false,
          steps: Math.min(6, options.steps ?? 6),
          budget: options.budget,
          timeoutMs: options.timeoutMs,
          maxOutput: Math.min(3072, options.maxOutput ?? 3072),
          contextTokens: Math.min(16000, options.contextTokens ?? 16000),
        }),
      ),
    )
  if (options.exec || restricted) plugins.push(commandPlugin(root, options))
  if (options.verify) plugins.push(verification(root, options.verify, options.sandbox))
  if (options.learn !== false) plugins.push(...projectLearning(root))
  for (const server of options.mcp ?? []) plugins.push(mcp({ ...server, root }))
  if (options.lsp) plugins.push(languageServer({ ...options.lsp, root }))
  if (options.extensions) plugins.push(extensions(options.extensions))
  return plugins.concat(options.plugins ?? [])
}

export function createHarness(options: HarnessOptions) {
  return boot(codingPreset(options))
}
