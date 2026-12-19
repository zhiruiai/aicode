import { type ChildProcess, execFile, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { Context } from 'cordis'
import { z } from 'zod'
import { defineTool, type Tool } from '../contracts.ts'
import { clip } from '../shared.ts'
import { confirm, type Approval } from './approval.ts'
import { processes, watch } from './processes.ts'
import { terminalDriver, type TerminalProcess } from './pty.ts'
import { dockerSandbox } from './sandbox.ts'
import { register } from './tools.ts'

const windows = process.platform === 'win32'

// Windows package-manager .cmd shims require a shell. Use their JS entry points directly.
export function nodeScript(program: string) {
  if (!windows) return
  const name = program.toLowerCase().replace(/\.cmd$/, '')
  if (!['npm', 'npx', 'pnpm', 'pnpx', 'yarn', 'corepack'].includes(name)) return
  const script =
    name === 'npm' || name === 'npx' ? `npm/bin/${name}-cli.js` : `corepack/dist/${name}.js`
  const path = join(dirname(process.execPath), 'node_modules', script)
  return existsSync(path) ? path : undefined
}

export function terminate(child: ChildProcess | TerminalProcess) {
  const { pid } = child
  if ('stdin' in child) {
    if (!pid) return
    // A grandchild can keep a pipe open after the parent exits.
    child.stdin?.destroy()
    child.stdout?.destroy()
    child.stderr?.destroy()
    if (windows && (child.exitCode !== null || child.signalCode !== null)) return
  } else if (!pid || pid < 1) {
    if (!windows) return child.kill()
    // ConPTY can publish its PID after spawn. Its own kill may wait for the
    // first output byte, which a silent program need never send.
    let attempts = 120
    const poll = setInterval(() => {
      if (!(child.pid > 0) && --attempts) return
      clearInterval(poll)
      if (child.pid > 0) terminate(child)
      else child.kill()
    }, 50)
    child.onExit(() => clearInterval(poll))
    return
  }
  if (windows) {
    const taskkill = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe')
    execFile(
      taskkill,
      ['/pid', String(pid), '/T', '/F'],
      { windowsHide: true, timeout: 2000 },
      (error) => {
        if (error) child.kill()
      },
    )
    return
  }
  try {
    process.kill(-pid, 'SIGKILL')
  } catch {
    child.kill('SIGKILL')
  }
}

// This limits accidental credential inheritance. An approved process still runs as the host user.
export function environment() {
  const env: NodeJS.ProcessEnv = { CI: 'true', NO_COLOR: '1' }
  for (const name of [
    'PATH',
    'HOME',
    'LANG',
    'LC_ALL',
    'TMPDIR',
    'TMP',
    'TEMP',
    'USER',
    'USERNAME',
    'USERPROFILE',
    'SYSTEMROOT',
    'SYSTEMDRIVE',
    'WINDIR',
    'COMSPEC',
    'PATHEXT',
    'APPDATA',
    'LOCALAPPDATA',
    'PROGRAMDATA',
    'PROGRAMFILES',
    'PROGRAMFILES(X86)',
  ]) {
    const value = process.env[name]
    if (value !== undefined) env[name] = value
  }
  return env
}

export interface CommandOptions {
  allow?: readonly (readonly string[])[]
  sandbox?: string
  /** Host jobs are task-scoped unless both the caller and the tool opt in to session scope. */
  processes?: boolean | 'session'
  /** Absolute trusted node-pty package directory outside the workspace. Implies processes. */
  pty?: string
  /** Optional foreground host adapter. It must honor both cancellation and timeout. */
  executeCommand?: (
    argv: readonly string[],
    signal: AbortSignal,
    timeoutMs: number,
  ) => Promise<{ code: number | null; output: string }>
  /** Invoked only after static authorization. Verification commands are separately trusted. */
  approveCommand?: Approval<readonly string[]>
}

type Completion = (
  ok: boolean,
  argv: readonly string[],
  signal: AbortSignal,
  report?: string,
) => void

/** The requested program ran and failed. Launch failures carry no check evidence. */
export class CommandExitError extends Error {}

declare module 'cordis' {
  interface Context {
    commandPolicy: {
      allows(argv: readonly string[]): boolean
      executeCommand?: CommandOptions['executeCommand']
    }
  }
  interface Events {
    'command/end': Completion
  }
}

export const commandSchema = z.strictObject({
  program: z.string().min(1),
  args: z.array(z.string()).default([]),
  timeoutMs: z.int().min(1).max(300_000).default(60_000),
})

function configure(root: string, options: CommandOptions) {
  const jobs = options.processes || options.pty !== undefined
  const restricted = options.allow !== undefined || options.sandbox !== undefined
  if (options.executeCommand && (jobs || restricted))
    throw Error('Client commands cannot be combined with local jobs, allowlists or containers')
  if (jobs && restricted) throw Error('Background processes require unrestricted host execution')
  const allowed =
    options.allow === undefined
      ? undefined
      : new Set(options.allow.map((argv) => JSON.stringify(argv)))
  const sandbox = options.sandbox === undefined ? undefined : dockerSandbox(root, options.sandbox)
  const allows = (argv: readonly string[]) => !allowed || allowed.has(JSON.stringify(argv))
  return {
    root,
    sandbox,
    allows,
    jobs,
    executeCommand: options.executeCommand,
    restricted: allowed !== undefined,
    approveCommand: options.approveCommand,
  }
}

export function commandTool(root: string, options: CommandOptions = {}): Tool {
  return runner(configure(root, options))
}

export function commandPlugin(root: string, options: CommandOptions = {}) {
  const config = configure(root, options)
  const sessions = options.processes === 'session'
  return register(
    'command',
    (ctx) => {
      ctx.provide('commandPolicy', { allows: config.allows, executeCommand: config.executeCommand })
      const jobs = config.jobs ? processes(ctx, options.approveCommand, sessions) : undefined
      const pty = options.pty === undefined ? undefined : terminalDriver(root, options.pty)
      return [runner(config, ctx, jobs, pty), ...(jobs?.tools ?? [])]
    },
    ...(sessions ? ['sessions'] : []),
  )
}

function runner(
  {
    root,
    sandbox,
    allows,
    restricted,
    approveCommand,
    executeCommand,
  }: ReturnType<typeof configure>,
  ctx?: Context,
  jobs?: ReturnType<typeof processes>,
  terminal?: ReturnType<typeof terminalDriver>,
): Tool {
  const scope = jobs?.sessions ? z.union([z.boolean(), z.literal('session')]) : z.boolean()
  const schema = jobs ? commandSchema.extend({ background: scope.optional() }) : commandSchema
  return defineTool({
    name: 'run',
    description:
      'Run a program in the workspace. Pass individual arguments, no shell.' +
      (jobs ? ' Set background for a job with piped stdin and a processLog ID.' : '') +
      (jobs?.sessions ? ' Use background="session" only to keep it between turns.' : '') +
      (terminal ? ' Set pty for an interactive background terminal (Enter: \\r, no end).' : '') +
      (restricted ? ' Only exact operator-approved argv allowed.' : '') +
      (sandbox ? ' Read-only Linux container, no network, use /tmp for scratch.' : ''),
    access: 'exec',
    schema: terminal ? schema.extend({ pty: z.boolean().optional() }) : schema,
    async run(input, { signal }) {
      const { program, args, timeoutMs } = input
      const pty = terminal && 'pty' in input && input.pty ? terminal : undefined
      const background = pty || ('background' in input && input.background) ? jobs : undefined
      const keep = 'background' in input && input.background === 'session'
      if (keep) background?.checkSession(signal)
      const argv = [program, ...args]
      if (argv.some((part) => part.includes('\0'))) throw Error('Invalid command argument')
      if (!allows(argv)) throw new Error('Denied by exact command allowlist')
      if (approveCommand) {
        const action = pty ? 'process:pty' : 'process:start'
        await confirm(
          approveCommand,
          keep
            ? [action + ':session', 'timeoutMs=' + timeoutMs, ...argv]
            : background
              ? [action, ...argv]
              : argv,
          signal,
          'Command denied by operator',
        )
      }
      signal.throwIfAborted()
      function finish(ok: boolean, report: string) {
        // A client terminal's exit status cannot certify a local verifier.
        ctx?.emit('command/end', ok, argv, signal, executeCommand ? undefined : report)
        if (!ok) throw new CommandExitError(report)
        return report
      }
      if (executeCommand) {
        let result
        try {
          result = await executeCommand(argv, signal, timeoutMs)
        } catch (error) {
          // A lost connection can hide a write, but is not a check result.
          ctx?.emit('process/exit', signal)
          throw error
        }
        signal.throwIfAborted()
        return finish(
          result.code === 0,
          `exit ${result.code ?? 'unknown'}\n${clip(result.output, 8192)}`.trimEnd(),
        )
      }
      background?.reserve()
      const env = environment()
      using container = sandbox?.(program, args, env)
      const script = container ? undefined : nodeScript(program)
      const file = container?.file ?? (script ? process.execPath : program)
      const params = container?.args ?? (script ? [script, ...args] : args)
      const child = pty
        ? pty(file, params, env)
        : spawn(file, params, {
            cwd: container?.cwd ?? root,
            env,
            stdio: [background ? 'pipe' : 'ignore', 'pipe', 'pipe'],
            windowsHide: true,
            detached: !windows,
          })
      const job = watch(
        child,
        keep ? undefined : signal,
        timeoutMs,
        () => terminate(child),
        !!background,
      )
      // ConPTY may publish its PID asynchronously.
      if (background && (pty || child.pid)) return background.track(job, signal, keep)
      const code = await job.done.finally(async () => {
        if (job.stopped) await container?.cleanup()
      })
      signal.throwIfAborted()
      const report = job.report()
      // docker run reserves 125–127 for daemon and command launch errors.
      if (container && (code === 125 || code === 126 || code === 127)) throw new Error(report)
      return finish(!job.stopped && code === 0, report)
    },
  })
}
