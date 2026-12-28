import { errorText } from '../shared.ts'
import { number, rsiPlugin, type Flags } from './options.ts'
import { version } from '../version.ts'
const actions = [
  'sessions',
  'export',
  'fork',
  'doctor',
  'list-models',
  'history',
  'undo',
  'recover',
  'lessons',
  'strategies',
  'rollback',
  'forget',
] as const

export async function manage(v: Flags, root: string, path: string, positionals: string[]) {
  const requested = actions.filter((key) => v[key] !== undefined)
  if (v.revision !== undefined && v.fork === undefined) throw Error('--revision requires --fork')
  const action = requested[0]
  if (!action) return false
  const maxArgs = action === 'list-models' ? 1 : 0
  if (
    requested.length !== 1 ||
    positionals.length > maxArgs ||
    v.rpc ||
    v.acp ||
    v.web ||
    v.desktop ||
    v.tui
  )
    throw Error('Choose one management operation without a task')
  console.log(JSON.stringify(await operation(action, v, root, path, positionals[0])))
  return true
}

async function operation(
  action: (typeof actions)[number],
  v: Flags,
  root: string,
  path: string,
  query?: string,
) {
  if (action === 'list-models') {
    const { switchableModelFromEnv } = await import('../plugins/model/index.ts')
    const snapshot = switchableModelFromEnv().models.snapshot()
    const search = query?.trim().toLowerCase()
    if (search)
      snapshot.available = snapshot.available.filter((id) => id.toLowerCase().includes(search))
    return snapshot
  }
  if (action === 'doctor') {
    const details = {
      version,
      node: process.version,
      root,
      typescript: available('typescript'),
      ...(v['acp-history'] && { acpForkAcrossCwd: true }),
    }
    try {
      const model = (await import('../plugins/model/config.ts')).modelInfo()
      const rsi = await rsiPlugin(v)
      const maxOutput = number(v['max-output'], 'max-output')
      if ((v.code || v.contract || v['test-first'] || v['check-code']) && !details.typescript)
        throw Error('Install typescript to use code tools')
      const client = v['acp-models'] && {
        ...(await import('../plugins/acp/models.ts')).acpModels().catalog,
        modes: (await import('../plugins/grants.ts')).permissionModes,
      }
      return { ...details, ready: true, ...model, ...client, maxOutput, ...(rsi && { rsi: true }) }
    } catch (error) {
      process.exitCode = 1
      return { ...details, ready: false, error: errorText(error) }
    }
  }
  const chat = ['sessions', 'export', 'fork'].includes(action)
  const changes = ['history', 'undo', 'recover'].includes(action)
  const { boot } = await import('../core/index.ts')
  const { database } = await import('../plugins/database.ts')
  const plugins = chat
    ? [(await import('../plugins/state.ts')).sessionStore(false, v.recall)]
    : changes
      ? [(await import('../plugins/history.ts')).history(root)]
      : (await import('../plugins/evolution.ts')).projectLearning(root)
  const ctx = await boot([database(changes && v['acp-history'] ? path + '.acp' : path), ...plugins])
  try {
    switch (action) {
      case 'sessions':
        return ctx.sessions.list()
      case 'export':
        return ctx.sessions.export(v.export!)
      case 'fork': {
        if (!v.session) throw Error('--fork requires --session SOURCE')
        ctx.sessions.fork(v.session, v.fork!, number(v.revision, 'revision'))
        return { forked: v.fork }
      }
      case 'history':
        return ctx.history.list()
      case 'undo':
        return await ctx.history.undo()
      case 'recover':
        return await ctx.history.recover()
      case 'strategies':
        return ctx.evolution.list()
      case 'rollback':
        return { rolledBack: ctx.evolution.rollback() }
      case 'lessons':
        return ctx.lessons.top()
      case 'forget':
        ctx.evolution.reset()
        ctx.lessons.reset()
        return []
    }
  } finally {
    await ctx.fiber.dispose()
  }
}

function available(name: string) {
  try {
    import.meta.resolve(name)
    return true
  } catch {
    return false
  }
}
