import { lstatSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'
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

// The verifier runs automatically after writes. Neither its executable nor its
// imports may be redirected into a directory the agent can edit.
function previewScript(root: string, cwd: string, node: string, cli?: string) {
  if (!cli || !/^node(?:\.exe)?$/i.test(basename(node))) return
  const base = dirname(dirname(cli))
  if (relative(join(base, 'dist', 'cli.js'), cli)) return
  const preview = join(base, 'extensions', 'preview')
  const script = join(preview, 'src', 'verify.ts')
  const dependency = join(preview, 'node_modules', 'playwright-core')
  try {
    const site = realpathSync.native(root)
    if (
      dirname(site) === site ||
      relative(root, site) ||
      site !== realpathSync.native(cwd) ||
      !statSync(site).isDirectory()
    )
      return
    if (lstatSync(join(dirname(script), 'node_modules'), { throwIfNoEntry: false })) return
    for (const file of [
      node,
      cli,
      script,
      join(base, 'dist', 'plugins', 'code', 'html.js'),
      join(base, 'dist', 'plugins', 'workspace', 'files.js'),
      join(base, 'dist', 'plugins', 'workspace', 'approval.js'),
      join(base, 'dist', 'plugins', 'approval.js'),
      join(dependency, 'package.json'),
      join(dependency, 'index.mjs'),
      join(dependency, 'index.js'),
      join(dependency, 'lib', 'bootstrap.js'),
      join(dependency, 'lib', 'coreBundle.js'),
    ]) {
      const path = relative(site, file)
      if (!isAbsolute(path) && !path.startsWith('..' + sep)) return
      const stat = statSync(file)
      if (relative(file, realpathSync.native(file)) || !stat.isFile() || stat.nlink !== 1) return
    }
    return script
  } catch {
    return undefined
  }
}

export function createHarnessAdapter(context: HarnessPluginContext): HarnessAdapter {
  const sessions = new Set<Session>()
  // AICode does not delegate to Host. Never pass a Host bearer token or override
  // the inspected gateway with the environment of an individual thread.
  const {
    AICODE_PREVIEW_ROOT: previewRoot,
    AICODE_PREVIEW_BROWSER: browser = 'chrome',
    AICODE_PREVIEW_CLICKS: clicks,
    ...environment
  } = withNodeRuntimeOnPath(context.environment)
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
      const { cwd } = input
      if (!isAbsolute(cwd)) return failure('invalidRequest', 'Expected an absolute workspace')
      const cli = installation()
      if (!cli) return failure('notInstalled', 'AICode installation missing')
      const args = [...cli.args, '--acp', ...clientFlags, '--tasks', '--write', '--snapshots']
      if (previewRoot && isAbsolute(previewRoot) && !relative(previewRoot, cwd)) {
        if (processes)
          return failure('configurationRequired', 'Disable AICODE_SESSION_PROCESSES for preview.')
        if (browser !== 'chrome' && browser !== 'msedge')
          return failure('configurationRequired', 'Set AICODE_PREVIEW_BROWSER to chrome or msedge.')
        const script = previewScript(previewRoot, cwd, cli.command, cli.args[0])
        if (!script)
          return failure(
            'configurationRequired',
            'Use a real preview directory and a separate, unlinked Node and AICode installation with dist/cli.js and extensions/preview dependencies.',
          )
        const verify = [cli.command, script, 'index.html', browser]
        if (clicks?.trim()) verify.push('--click', ...clicks.trim().split(/\s+/))
        args.push('--no-learn', '--verify', JSON.stringify(verify))
      }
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
      if (environment.AICODE_FOCUS === '1') args.push('--focus')
      if (environment.AICODE_MODEL_SUMMARY === '1') args.push('--model-summary')
      if (team) args.push('--team')
      if (processes) args.push('--exec', '--session-processes')
      const transfer = input.kind === 'fork' && source !== undefined && cwd !== source.cwd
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
          cwd,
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
