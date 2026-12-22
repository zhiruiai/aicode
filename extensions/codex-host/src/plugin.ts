import { statSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import type { HarnessAdapter, HarnessInspection } from '@codexhost/harness-adapter'
import type { HarnessPluginContext } from '@codexhost/harness-adapter/plugin'
import {
  commandInvocation,
  resolveHarnessExecutable,
  runInstallationCommand,
  withNodeRuntimeOnPath,
  versionFromOutput,
} from '@codexhost/harness-discovery'
import { nativeCheckpointRefSchema, nativeSessionRefSchema } from '@codexhost/shared-contracts'
import { capabilities, failure, harnessId, Session } from './session.js'
import { catalog, choose } from './configuration.js'

const clientFlags = [
  '--acp-history',
  '--acp-grants',
  '--acp-models',
  '--acp-ignore-mcp',
  '--check-code',
]

function searchPlugin(cli: string | undefined) {
  if (!cli) return
  const search = join(dirname(cli), 'plugins', 'mcp', 'web-search.js')
  if (statSync(search, { throwIfNoEntry: false })?.isFile()) return search
}

function locate({ environment, launchCommand }: HarnessPluginContext) {
  const find = (command: string) =>
    resolveHarnessExecutable({ id: harnessId, command }, { environment })?.executable
  const target = launchCommand || environment.AICODE_CLI
  const cli = target || find('aicode')
  if (!cli || !isAbsolute(cli)) return
  const path = statSync(cli, { throwIfNoEntry: false })?.isDirectory()
    ? join(cli, 'dist', 'cli.js')
    : cli
  if (!statSync(path, { throwIfNoEntry: false })?.isFile()) return
  if (!/\.[cm]?js$/i.test(path)) return { command: path, args: [] }
  const node = find('node')
  if (node && isAbsolute(node)) return { command: node, args: [path] }
}

export function createHarnessAdapter(context: HarnessPluginContext): HarnessAdapter {
  const sessions = new Set<Session>()
  // AICode does not delegate to Host. Never pass a Host bearer token or override
  // the inspected gateway with the environment of an individual thread.
  const environment = { ...withNodeRuntimeOnPath(context.environment) }
  const team = environment.AICODE_TEAM === '1'
  const processes = environment.AICODE_SESSION_PROCESSES === '1'
  for (const key of Object.keys(environment))
    if (key.toUpperCase() === 'CODEXHOST_RUNTIME_TOKEN') delete environment[key]
  const installation = () => locate({ ...context, environment })
  let cached: Promise<HarnessInspection> | undefined
  let closed = false

  async function probe(): Promise<HarnessInspection> {
    const cli = installation()
    if (!cli)
      return {
        status: 'notInstalled',
        error: failure('notInstalled', 'Select an AICode installation and install Node.js 24.12+.')
          .error,
      }
    if (environment.AICODE_WEB_SEARCH === '1' && !searchPlugin(cli.args[0]))
      return {
        status: 'unavailable',
        error: failure(
          'configurationRequired',
          'Search is enabled. Select a complete AICode installation with dist/plugins/mcp/web-search.js.',
        ).error,
      }
    const result = JSON.parse(
      await runInstallationCommand(
        cli.command,
        [...cli.args, '--doctor', ...clientFlags],
        environment,
        5000,
      ),
    )
    const [major = 0, minor = 0] = String(result.node).slice(1).split('.').map(Number)
    if (!(major > 24 || (major === 24 && minor >= 12)))
      return {
        status: 'unavailable',
        error: failure('configurationRequired', 'AICode requires Node.js 24.12 or newer on PATH.')
          .error,
      }
    if (!result.ready || typeof result.model !== 'string' || !result.typescript)
      throw Error('Invalid AICode configuration')
    const forkAcrossCwd =
      environment.AICODE_FORK_ACROSS_CWD === '1' && result.acpForkAcrossCwd === true
    return catalog(result, {
      ...capabilities,
      history: { ...capabilities.history, forkAcrossCwd },
      ...(team && { subagents: { observe: true, readTranscript: false } }),
    })
  }

  async function inspect({ refresh = false } = {}): Promise<HarnessInspection> {
    if (closed)
      return {
        status: 'unavailable',
        error: failure('invalidState', 'AICode adapter closed').error,
      }
    if (!cached || refresh) {
      const pending = probe().catch((): HarnessInspection => ({
        status: 'unavailable',
        error: failure(
          'configurationRequired',
          'Update AICode and check Node.js 24.12+, TypeScript and model settings with aicode --doctor --acp-models --check-code.',
        ).error,
      }))
      cached = pending
      if ((await pending).status !== 'ready' && cached === pending) cached = undefined
      return pending
    }
    return cached
  }

  return {
    harnessId,
    inspect,
    async installation(action) {
      const cli = installation()
      if (!cli) throw Error('AICode not installed')
      if (action === 'update') throw Error('Update AICode manually and rebuild the installation.')
      const version = await runInstallationCommand(
        cli.command,
        [...cli.args, '--version'],
        environment,
        5000,
      )
      return {
        currentVersion: versionFromOutput(version),
        latestVersion: 'unknown',
        latestVersionKind: 'unknown',
        canUpdate: false,
        updateAvailable: false,
        manualUpdateUrl: 'https://github.com/zhiruiai/aicode',
      }
    },
    async open(input) {
      if (input.kind === 'create' && input.executionPolicy === 'unattended-full-access')
        return failure('unsupported', 'AICode requires an interactive thread')
      if (input.kind !== 'create') {
        const source = input.kind === 'resume' ? input.nativeRef : input.sourceRef
        if (
          !nativeSessionRefSchema.safeParse(source).success ||
          source.harnessId !== harnessId ||
          source.locator !== undefined
        )
          return failure('invalidRequest', 'Incorrect AICode session identity')
        if (input.kind === 'fork') {
          const { checkpoint } = input
          if (
            !nativeCheckpointRefSchema.safeParse(checkpoint).success ||
            checkpoint.harnessId !== harnessId ||
            checkpoint.locator !== undefined ||
            checkpoint.nativeSessionId !== source.nativeSessionId ||
            !/^[1-9]\d*$/.test(checkpoint.checkpointId) ||
            !Number.isSafeInteger(Number(checkpoint.checkpointId))
          )
            return failure('checkpointNotFound', 'Invalid AICode fork checkpoint')
        }
      }
      if (!isAbsolute(input.cwd)) return failure('invalidRequest', 'Expected an absolute workspace')
      const inspection = await inspect()
      if (closed) return failure('invalidState', 'AICode adapter closed')
      if (inspection.status !== 'ready') return failure('unavailable', inspection.error.message)
      // Host omits preferences on fork. Carry only the source's confirmed settings,
      // never its temporary tool grants. ACP validates the actual workspace.
      const matches =
        input.kind === 'fork'
          ? [...sessions].filter(
              (s) => s.initialState.nativeRef?.nativeSessionId === input.sourceRef.nativeSessionId,
            )
          : []
      const source = matches[0]
      if (matches.some((s) => s.cwd !== source?.cwd))
        return failure('invalidState', 'Ambiguous AICode source workspace')
      const settings = choose(inspection, input.kind === 'fork' ? {} : input, source?.selection)
      if (!settings)
        return failure(
          'invalidRequest',
          'Unknown AICode model, thinking level or permission mode. Refresh the catalog.',
        )
      const cli = installation()
      if (!cli) return failure('notInstalled', 'AICode installation missing')
      const args = [...cli.args, '--acp', ...clientFlags, '--tasks', '--write', '--snapshots']
      if (environment.AICODE_FOCUS === '1') args.push('--focus')
      if (team) args.push('--team')
      if (processes) args.push('--exec', '--session-processes')
      const transfer = input.kind === 'fork' && source !== undefined && input.cwd !== source.cwd
      if (transfer) {
        if (!inspection.capabilities.history.forkAcrossCwd)
          return failure('unsupported', 'AICode cross-workspace forks are disabled')
        const ref = source.forkReference(input.checkpoint.checkpointId)
        if (!ref) return failure('checkpointNotFound', 'Reopen the AICode source thread to fork')
        args.push('--acp-fork-from', ref)
      }
      if (environment.AICODE_WEB_SEARCH === '1') {
        const search = searchPlugin(cli.args[0])
        if (!search) return failure('unavailable', 'AICode search plugin is missing')
        args.push('--plugin', search)
      }
      const session = new Session(inspection, settings, () => sessions.delete(session), processes)
      sessions.add(session)
      return session.open(
        {
          invocation: commandInvocation(cli.command, args, environment),
          environment,
          cwd: input.cwd,
        },
        input,
        transfer,
      )
    },
    async close() {
      closed = true
      cached = undefined
      await Promise.all(Array.from(sessions, (session) => session.close()))
    },
  }
}
