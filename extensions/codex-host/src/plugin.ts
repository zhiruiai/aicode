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
import { harnessModelRefSchema } from '@codexhost/shared-contracts'
import { capabilities, failure, harnessId, Session } from './session.js'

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
  const environment = withNodeRuntimeOnPath(context.environment)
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
    const result = JSON.parse(
      await runInstallationCommand(
        cli.command,
        [...cli.args, '--doctor', '--check-code'],
        environment,
        5000,
      ),
    )
    if (!result.ready || typeof result.model !== 'string')
      throw Error('Invalid AICode configuration')
    const ref = harnessModelRefSchema.parse({ id: result.model })
    return {
      status: 'ready',
      capabilities,
      catalog: {
        models: [{ ref, label: result.model.slice(0, 256) }],
        defaultModel: ref,
        thinkingOptions: [],
      },
    }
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
          'Run aicode --doctor --check-code with the Host model environment.',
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
      if (input.kind === 'fork' || input.kind === 'rollbackLastTurn')
        return failure('unsupported', 'ACP does not support this history operation')
      if (input.kind === 'create' && input.executionPolicy === 'unattended-full-access')
        return failure('unsupported', 'AICode requires an interactive thread')
      if (
        input.kind === 'resume' &&
        (input.nativeRef.harnessId !== harnessId || !input.nativeRef.nativeSessionId)
      )
        return failure('invalidRequest', 'Incorrect AICode session identity')
      if (!isAbsolute(input.cwd)) return failure('invalidRequest', 'Expected an absolute workspace')
      const inspection = await inspect()
      if (closed) return failure('invalidState', 'AICode adapter closed')
      if (inspection.status !== 'ready') return failure('unavailable', inspection.error.message)
      const model = inspection.catalog.defaultModel!
      if (
        input.thinkingOptionId ||
        input.permissionModeId ||
        input.model?.serviceTier ||
        (input.model && input.model.id !== model.id)
      )
        return failure('unsupported', 'Use the configured AICode model and permissions')
      const cli = installation()
      if (!cli) return failure('notInstalled', 'AICode installation missing')
      const env = { ...environment, ...input.environment, AICODE_MODEL: model.id }
      const args = [
        ...cli.args,
        '--acp',
        '--acp-history',
        '--acp-grants',
        '--acp-ignore-mcp',
        '--tasks',
        '--write',
        '--snapshots',
        '--check-code',
      ]
      if (environment.AICODE_WEB_SEARCH === '1' && cli.args[0]) {
        const search = join(dirname(cli.args[0]), 'plugins', 'mcp', 'web-search.js')
        if (statSync(search, { throwIfNoEntry: false })?.isFile()) args.push('--plugin', search)
      }
      const session = new Session(model, () => sessions.delete(session))
      sessions.add(session)
      return session.open(
        {
          invocation: commandInvocation(cli.command, args, env),
          environment: env,
          cwd: input.cwd,
        },
        input.kind === 'resume' ? input.nativeRef.nativeSessionId : undefined,
      )
    },
    async close() {
      closed = true
      cached = undefined
      await Promise.all(Array.from(sessions, (session) => session.close()))
    },
  }
}
