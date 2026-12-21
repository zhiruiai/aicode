import { parseArgs } from 'node:util'
import { readFile } from 'node:fs/promises'
import { realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, posix } from 'node:path'
import { createHash } from 'node:crypto'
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
  --acp-history       Persist ACP sessions separately for list/load/resume (requires --acp)
  --acp-grants        Offer explicit session grants and workspace file trust (requires --acp)
  --acp-ignore-mcp    Discard client-supplied MCP servers instead of rejecting the session
  --acp-terminal      Run commands via the editor terminal (requires --acp --exec)
  --acp-files         Offer editor buffer tools when advertised by the client
  --acp-audio         Accept WAV/MP3 prompts for audio-capable Chat Completions models
  --rpc               Serve JSON-RPC 2.0 over stdio
  -p, --print         Print only the final answer. Combine piped input with a task.
  --sessions          List saved sessions in this workspace
  --export NAME       Export completed exchanges as JSON
  --fork NAME         Fork --session into NAME, optionally up to --revision N
  --contract FILE     Require a workspace TS acceptance file to typecheck (repeatable)
  --test-first        Require named in-memory TS type cases before TS/JS edits (includes --check-code)
  --check-code        Enable --code and verify new local TS/JS errors after edits
  --repo-map          Send ranked TS/JS declarations once for tasks without named files (includes --code)
  --focus             Send up to four small JS/TS files named in the request as context
  --root DIR          Workspace (current directory by default)
  --code              TS/JS symbols, references, diagnostics, imports and retrieval
  --tasks             Enable task plans and recovery drafts (--session persists drafts)
  --task-notes        Include redacted checkpoints and failed checks in drafts (implies --tasks)
  --recall            Retain and recall masked tool details in this session (plaintext)
  --team              Enable parallel workers in disposable workspace copies
  -t, --tools LIST    Limit tools to comma-separated names or * patterns
  --exclude-tools LIST  Remove matching tools after selection
  --no-tools          Disable all tool calls
  --write             Enable create and edit tools
  --snapshots         Store change history for file tools (plaintext)
  --history           List recorded changes and exit
  --undo              Restore last recorded edit/create if unchanged and exit
  --recover           Reconcile interrupted file transactions and exit
  --verify "npm test" Run this trusted check after edits or commands (space-separated argv)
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
  --budget N          Total input + output token budget (250000)
  --max-output N      Maximum output tokens per request (8192)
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
OpenRouter: OPENROUTER_API_KEY [AICODE_MODEL]
Set AICODE_PROVIDER to deepseek, openai, anthropic, openrouter, llama or custom.`

export function parse() {
  const flag = { type: 'boolean' } as const
  const value = { type: 'string' } as const
  const repeated = { ...value, multiple: true } as const
  const { values: v, positionals } = parseArgs({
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
      acp: flag,
      'acp-history': flag,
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
      'repo-map': flag,
      'test-first': flag,
      tasks: flag,
      'task-notes': flag,
      recall: flag,
      write: flag,
      team: flag,
      tools: { ...value, short: 't' },
      'exclude-tools': value,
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
      timeout: value,
      plugin: repeated,
      catalog: value,
      package: value,
      install: repeated,
    },
  })

  return { v, positionals }
}

export function workspace(dir = process.cwd()) {
  const root = realpathSync.native(dir)
  if (!statSync(root).isDirectory()) throw Error('--root must point to a directory')
  const id = createHash('sha256').update(root).digest('hex').slice(0, 24)
  return { root, path: join(homedir(), '.aicode', id + '.sqlite') }
}

export type Flags = ReturnType<typeof parse>['v']

export function toolFilter(v: Flags) {
  if (v['no-tools']) {
    if (v.tools !== undefined || v['exclude-tools'] !== undefined)
      throw Error('--no-tools cannot be combined with tool lists')
    return () => false
  }
  function patterns(list?: string) {
    return list?.split(',').map((item) => {
      const pattern = item.trim()
      if (!/^[a-zA-Z0-9_*-]{1,128}$/.test(pattern)) throw Error('Invalid tool pattern')
      return pattern
    })
  }
  const include = patterns(v.tools)
  const exclude = patterns(v['exclude-tools'])
  if (!include && !exclude) return
  return (name: string) => {
    const matches = (pattern: string) => posix.matchesGlob(name, pattern)
    return (!include || include.some(matches)) && !exclude?.some(matches)
  }
}

export function number(raw: string | undefined, label: string) {
  return raw === undefined ? undefined : positive(Number(raw), label)
}

export function command(raw: string) {
  if (!raw.trim()) throw Error('Expected a non-empty command')
  return raw.trim().split(/\s+/)
}
export async function config(path: string): Promise<unknown> {
  const value = await readFile(path, 'utf8')
  try {
    return JSON.parse(value.replace(/^\uFEFF/, ''))
  } catch {
    throw Error('Invalid configuration JSON: ' + path)
  }
}
