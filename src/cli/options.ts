import { parseArgs } from 'node:util'
import { readFile } from 'node:fs/promises'
import { realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, posix } from 'node:path'
import { createHash } from 'node:crypto'
import type { RsiRevision } from '../plugins/rsi.ts'
import { positive } from '../shared.ts'
export const help = `aicode [options] [task]    Omit task for interactive use or pipe a prompt on stdin.

  --version           Show package version
  --doctor            Check local configuration (no network)
  --provider NAME     Select the configured provider for this process
  --model ID          Override the literal model ID for this process
  --thinking LEVEL    Override the model's reasoning level
  --list-models [query]  Search local model choices for configured providers and exit
  --plain             Line editor instead of full-screen UI
  --tui               Require full-screen UI (default on supported terminals)
  --setup             Configure a model for this TUI process only, without saving keys
  --tui-config FILE   Preferences JSON (profile, bindings, palette, theme, expanded, mouse, inlineImages)
  --web               Serve browser UI on an authenticated, random loopback port
  --desktop           Launch the local UI in a dedicated browser app window
  --acp               Serve ACP editor requests over stdio (temporary sessions)
  --acp-history       Persist ACP sessions or select ACP snapshots for --history, --recover, --undo
  --acp-fork-from REF  Authorize one text fork from WORKSPACE_ID:SESSION_ID:REVISION (--acp-history)
  --acp-models        Select configured models and thinking levels in ACP or list with --doctor
  --acp-grants        Offer explicit session grants and workspace file trust (requires --acp)
  --acp-ignore-mcp    Discard client-supplied MCP servers instead of rejecting the session
  --acp-terminal      Run commands via the editor terminal (requires --acp --exec)
  --acp-files         Offer editor buffer tools when advertised by the client
  --acp-audio         Accept WAV/MP3 prompts for audio-capable Chat Completions models
  --rpc               Serve JSON-RPC 2.0 over stdio
  --mode rpc          Serve Pi-compatible JSON lines over stdio
  --pi-extension PATH Load a trusted Pi extension or package (repeatable, full host access)
  --codemode DIR      Run read-only JS with a trusted quickjs-emscripten installation
  -p, --print         Print only the final answer. Combine piped input with a task.
  --sessions          List saved sessions in this workspace
  --export NAME       Export completed exchanges as JSON
  --fork NAME         Fork --session into NAME, optionally up to --revision N
  --contract FILE     Require a workspace TS acceptance file to typecheck (repeatable)
  --test-first        Require named in-memory TS type cases before TS/JS edits (includes --check-code)
  --check-code        Enable --code and check TS/JS edits and static HTML pages
  --repo-map          Send ranked TS/JS declarations once for tasks without named files (includes --code)
  --focus             Send up to four named JS/TS, HTML, CSS/SCSS, Vue or Svelte files as context
  --focus-shared      Like --focus, allowing a named file to use the full 8 KiB total
  --rsi FILE          Load a reviewed RSI policy JSON for this process (no training)
  --no-rsi            Ignore AICODE_RSI_CONFIG (absolute JSON path)
  --root DIR          Workspace (current directory by default)
  --code              TS/JS symbols, references, diagnostics, imports and retrieval
  --tasks             Enable task plans and recovery drafts (--session persists drafts)
  --task-notes        Include redacted checkpoints and failed checks in drafts (implies --tasks)
  --recall            Retain and recall masked tool details in this session (plaintext)
  --engram EXE        Enable project memory with a trusted absolute Engram path (plaintext)
  --rsi-memory        Learn verified workspace routes and repair strategies with --engram
  --team              Enable parallel workers in disposable workspace copies
  -t, --tools LIST    Allow names or * patterns, or adjust defaults with +name,-name
  -xt, --exclude-tools LIST  Remove matching tools after selection
  -nbt, --no-builtin-tools   Start with only plugin and MCP tools
  -nt, --no-tools     Disable all tool calls
  --write             Enable create and edit tools
  --snapshots         Store change history for file tools (plaintext)
  --history           List recorded changes and exit
  --undo              Restore last recorded edit/create if unchanged and exit
  --recover           Reconcile interrupted file transactions and exit
  --verify "npm test" Run this trusted check after edits or commands (words or JSON argv)
  --allow "npm test"  Enable run for these exact argv only (repeatable)
  --sandbox IMAGE     Run tools/checks in a local Linux Docker image, workspace read-only
  --exec              Allow arbitrary host programs. No OS sandbox.
  --processes         Allow background jobs, logs and stdin for this task (requires --exec)
  --session-processes Allow jobs across turns of the same live session (--exec, no --verify)
  --pty DIR           Trusted node-pty package directory (implies --processes, needs --exec)
  --session NAME      Save and resume completed exchanges for this workspace
  -c, --continue      Continue the last session written in this workspace
  -r, --resume        Start the TUI with the saved session picker
  --no-learn          Disable learning from project verification commands
  --lessons           Show learned project checks and exit
  --strategies        Show candidate and active verification sequences
  --rollback          Retire current sequence and restore a valid predecessor
  --forget            Reset learned checks and strategies for this workspace
  --steps N           Model calls per task (24)
  --context N         Estimated input tokens per request (32000)
  --model-summary     Use a spare step for automatic session summaries under context pressure
  --budget N          Total input + output token budget (250000)
  --max-output N      Hard output cap (AICODE_MAX_OUTPUT). Default 8192, split retry up to 16384
  --timeout N         Task timeout in seconds (600)
  --plugin PATH       Load a trusted ESM plugin (repeatable, full host access)
  --package ACTION    list | install/update NAME --catalog FILE | remove NAME
  --catalog FILE      Search a pinned catalog or @user with /catalog
  --install NAME      Mount a verified catalog plugin for this process (repeatable)
  --instructions FILE Include selected workspace guidance, e.g. AGENTS.md (repeatable)
  --skills PATH       Expose SKILL.md or a directory of skills on demand (repeatable)
  --mcp FILE          stdio or Streamable HTTP MCP server JSON (repeatable, requires --exec)
  --lsp FILE          Local language server JSON (requires --exec)
  --json              Emit newline-delimited JSON for one task
  -h, --help          Print this message

DeepSeek: DEEPSEEK_API_KEY [AICODE_MODEL]
Anthropic: ANTHROPIC_API_KEY [AICODE_MODEL]
OpenAI:   OPENAI_API_KEY AICODE_MODEL
Custom:   AICODE_BASE_URL AICODE_MODEL [AICODE_API_KEY]
Local:    AICODE_LLAMA_URL AICODE_MODEL [AICODE_LLAMA_API_KEY]
Named:    AICODE_PROVIDERS AICODE_<NAME>_BASE_URL [AICODE_<NAME>_API_KEY]
OpenRouter: OPENROUTER_API_KEY [AICODE_MODEL]
Set AICODE_PROVIDER to deepseek, openai, anthropic, openrouter, llama or custom.`

export function parse() {
  const flag = { type: 'boolean' } as const
  const value = { type: 'string' } as const
  const repeated = { ...value, multiple: true } as const
  // parseArgs takes single-letter aliases and treats a leading -name as another flag.
  const args = process.argv.slice(2)
  for (let i = 0; i < args.length && args[i] !== '--'; i++) {
    const arg = args[i]!
    if (arg === '-nt') args[i] = '--no-tools'
    else if (arg === '-nbt') args[i] = '--no-builtin-tools'
    else if (arg === '-xt') args[i] = '--exclude-tools'
    else if ((args[i - 1] === '--tools' || args[i - 1] === '-t') && /^-\w./.test(arg)) {
      args.splice(i - 1, 2, '--tools=' + arg)
      i--
    }
  }
  const { values: v, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      help: { ...flag, short: 'h' },
      json: flag,
      print: { ...flag, short: 'p' },
      plain: flag,
      tui: flag,
      setup: flag,
      'tui-config': value,
      rpc: flag,
      mode: value,
      'pi-extension': repeated,
      codemode: value,
      acp: flag,
      'acp-history': flag,
      'acp-fork-from': value,
      'acp-models': flag,
      'acp-grants': flag,
      'acp-ignore-mcp': flag,
      'acp-terminal': flag,
      'acp-files': flag,
      'acp-audio': flag,
      web: flag,
      desktop: flag,
      version: { ...flag, short: 'v' },
      doctor: flag,
      provider: value,
      model: value,
      thinking: value,
      'list-models': flag,
      sessions: flag,
      export: value,
      fork: value,
      revision: value,
      'check-code': flag,
      focus: flag,
      'focus-shared': flag,
      rsi: value,
      'no-rsi': flag,
      'repo-map': flag,
      'test-first': flag,
      tasks: flag,
      'task-notes': flag,
      recall: flag,
      engram: value,
      'rsi-memory': flag,
      write: flag,
      team: flag,
      tools: { ...value, short: 't' },
      'exclude-tools': value,
      'no-builtin-tools': flag,
      'no-tools': flag,
      code: flag,
      snapshots: flag,
      history: flag,
      undo: flag,
      recover: flag,
      strategies: flag,
      rollback: flag,
      allow: repeated,
      sandbox: value,
      contract: repeated,
      instructions: repeated,
      skills: repeated,
      mcp: repeated,
      lsp: value,
      verify: value,
      exec: flag,
      processes: flag,
      'session-processes': flag,
      pty: value,
      'no-learn': flag,
      forget: flag,
      lessons: flag,
      root: value,
      session: value,
      continue: { ...flag, short: 'c' },
      resume: { ...flag, short: 'r' },
      steps: value,
      budget: value,
      'max-output': value,
      context: value,
      'model-summary': flag,
      timeout: value,
      plugin: repeated,
      catalog: value,
      package: value,
      install: repeated,
    },
  })

  if (v.mode !== undefined) {
    if (v.mode !== 'rpc' || v.rpc) throw Error('Choose --mode rpc or --rpc')
    v.rpc = true
  }
  return { v, positionals }
}

export function workspace(dir = process.cwd()) {
  const root = realpathSync.native(dir)
  if (!statSync(root).isDirectory()) throw Error('--root must point to a directory')
  const id = workspaceId(root)
  return { root, id, path: workspacePath(id) }
}

export function workspaceId(root: string) {
  return createHash('sha256').update(root).digest('hex').slice(0, 24)
}

export function workspacePath(id: string) {
  if (!/^[a-f0-9]{24}$/.test(id)) throw Error('Invalid workspace ID')
  return join(homedir(), '.aicode', id + '.sqlite')
}

export type Flags = ReturnType<typeof parse>['v']

export async function rsiPlugin(v: Flags) {
  const adaptive = v['rsi-memory']
  if (adaptive && (!v.engram || v['no-rsi']))
    throw Error('--rsi-memory requires --engram and excludes --no-rsi')
  if (v['no-rsi']) {
    if (v.rsi !== undefined) throw Error('Choose --rsi FILE or --no-rsi')
    return
  }
  const path = v.rsi ?? process.env.AICODE_RSI_CONFIG
  if (path === undefined) {
    if (!adaptive) return
    const { rsi } = await import('../plugins/rsi.ts')
    return rsi({ focus: false, progress: false, prompt: '' }, true)
  }
  if (v.rsi === undefined && !isAbsolute(path))
    throw Error('AICODE_RSI_CONFIG requires an absolute path')
  const { read } = await import('../plugins/workspace/settings.ts')
  const { rsi } = await import('../plugins/rsi.ts')
  const text = await read(path)
  let policy: RsiRevision
  let plugin
  try {
    policy = JSON.parse(text)
    plugin = rsi(policy, adaptive)
  } catch {
    throw Error('Invalid RSI policy JSON. Supply the reviewed policy object only.')
  }
  if (policy.progress && !(v['check-code'] || v['test-first'] || v.contract))
    throw Error('RSI progress requires --check-code, --test-first or --contract')
  return plugin
}

// Plugins can reuse the name of an optional tool when its provider is absent.
function builtinNames(v: Flags) {
  const names = ['checkpoint', 'list', 'search', 'read', 'write', 'edit']
  if (v.exec || v.allow || v.sandbox !== undefined) names.push('run')
  if (v.processes || v['session-processes'] || v.pty !== undefined)
    names.push('processLog', 'manageProcess')
  if (v.code || v['repo-map'] || v['check-code'] || v['test-first'] || v.contract) {
    names.push('code')
    if (v.write) names.push('rename')
    if (v['test-first']) names.push('type_cases')
  }
  if (v.tasks || v['task-notes']) names.push('plan')
  if (v.recall) names.push('recall')
  if (v.team) names.push('delegate')
  if (v.codemode !== undefined) names.push('codemode')
  if (v.skills) names.push('skill')
  if (v.lsp) names.push('lsp')
  if (v['acp-files']) names.push('readBuffer', 'writeBuffer')
  return names
}

export function toolFilter(v: Flags) {
  if (v['no-tools']) {
    if (v.tools !== undefined || v['exclude-tools'] !== undefined || v['no-builtin-tools'])
      throw Error('--no-tools cannot be combined with other tool selection options')
    return () => false
  }
  const split = (list?: string) => list?.split(',').map((item) => item.trim())
  let include = split(v.tools)
  const exclude = split(v['exclude-tools'])
  if (!include && !exclude && !v['no-builtin-tools']) return
  const changes = new Map<string, boolean>()
  if (v['no-builtin-tools']) for (const name of builtinNames(v)) changes.set(name, false)
  if (include?.some((entry) => /^[+-]/.test(entry))) {
    for (const entry of include) {
      if (!/^[+-]\w[\w-]{0,63}$/.test(entry))
        throw Error('Use only exact +name and -name entries when adjusting --tools')
      changes.set(entry.slice(1), entry[0] === '+')
    }
    include = undefined
  }
  for (const pattern of [...(include ?? []), ...(exclude ?? [])])
    if (!/^[\w*-]{1,128}$/.test(pattern)) throw Error('Invalid tool pattern')
  return (name: string) => {
    const matches = (pattern: string) => posix.matchesGlob(name, pattern)
    if (exclude?.some(matches)) return false
    if (include) return include.some(matches)
    return changes.get(name) ?? true
  }
}

export function number(raw: string | undefined, label: string) {
  return raw === undefined ? undefined : positive(Number(raw), label)
}

export function command(raw: string) {
  if (!raw.trim()) throw Error('Expected a non-empty command')
  return raw.trim().split(/\s+/)
}

export function verifyCommand(raw: string) {
  if (!raw.trimStart().startsWith('[')) return command(raw)
  const argv: unknown = JSON.parse(raw)
  if (
    !Array.isArray(argv) ||
    !argv[0] ||
    !argv.every((s) => typeof s === 'string' && !s.includes('\0'))
  )
    throw Error('Expected --verify to contain a program and string arguments')
  return argv as string[]
}
export async function config(path: string): Promise<unknown> {
  const value = await readFile(path, 'utf8')
  try {
    return JSON.parse(value.replace(/^\uFEFF/, ''))
  } catch {
    throw Error('Invalid configuration JSON: ' + path)
  }
}
