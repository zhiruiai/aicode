import type { Model } from '../../contracts.ts'
import { anthropicModel, type AnthropicOptions } from './anthropic.ts'
import { chatModel, type ChatOptions } from './chat.ts'
import { checkName, configuration, namedProvider, providersFor, suggestedModels } from './config.ts'
import { levels } from './thinking.ts'
import { llamaRouter } from './llama.ts'
import { official } from './credentials.ts'
import { openRouterAuth } from './openrouter.ts'
export { modelInfo } from './config.ts'
export { withStoredCredential } from './credentials.ts'
export { anthropicModel, chatModel, type AnthropicOptions, type ChatOptions }

function create(
  { protocol, options }: ReturnType<typeof configuration>,
  fetch?: typeof globalThis.fetch,
) {
  return (protocol === 'anthropic' ? anthropicModel : chatModel)({ ...options, fetch })
}

export function modelFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  fetch?: typeof globalThis.fetch,
): Model {
  return create(configuration(env), fetch)
}

export type ModelSelection = ReturnType<typeof switchableModelFromEnv>['models']

/** Legacy switchModel changes a literal model name. models.select also accepts provider/name. */
export function switchableModelFromEnv(
  source: NodeJS.ProcessEnv = process.env,
  fetch = globalThis.fetch,
) {
  const providers = providersFor(source)
  const startup = configuration(source, [], providers)
  const { provider: home, options } = startup
  const initial = options.model
  const env: NodeJS.ProcessEnv = { AICODE_LLAMA_URL: source.AICODE_LLAMA_URL }
  const names = Object.keys(providers)
  const owners = new Map<string, string>()
  for (const id of names) {
    const { key } = providers[id]!
    const value = (env[key] = source[key])
    if (value) owners.set(value, id)
  }
  let provider = home
  let current = home + '/' + initial
  const preferences = new Map([[current, options.thinking ?? 'default']])
  let active: Model | undefined = create(startup, fetch)
  let protocol = startup.protocol
  const model: Model = {
    async complete(request) {
      if (!active) throw new Error('No active model. Select a model or log in.')
      return active.complete(request)
    },
  }
  const known = new Set([current])
  function registerProvider(
    id: string,
    baseURL: string,
    models: string[],
    messages: boolean,
    key?: string,
  ) {
    const keys = new Set(owners.keys())
    const entry = namedProvider(providers, id, baseURL, models[0] ?? '', key, keys)
    if (key) keys.add(key)
    if (!models.length) throw Error('Expected at least one model')
    checkName(id, keys)
    const routes = models.map((name) => {
      if (!name.trim() || /\p{Cc}/u.test(name) || name.includes('://'))
        throw Error('Invalid model name')
      checkName(name, keys)
      return id + '/' + name
    })
    providers[id] = { ...entry, messages }
    names.push(id)
    if (key) {
      env[entry.key] = key
      owners.set(key, id)
    }
    for (const route of routes) known.add(route)
    return routes
  }
  let scoped = new Map<string, string[]>()
  function snapshot() {
    const available = new Set(known)
    const configured = names.filter((id) => {
      const { key, baseURL } = providers[id]!
      return official(id) ? env[key] : baseURL
    })
    for (const provider of configured)
      for (const name of suggestedModels(provider)) available.add(provider + '/' + name)
    return {
      current,
      available: [...available],
      scope: [...scoped.keys()],
      providers: configured,
      thinking: preferences.get(current) ?? 'default',
      levels: current ? levels(protocol, current.slice(provider.length + 1)) : [],
    }
  }
  function change(
    target: string,
    name: string,
    level = preferences.get(target + '/' + name),
    credentials = env,
  ) {
    const config = configuration(
      { ...credentials, AICODE_PROVIDER: target, AICODE_MODEL: name, AICODE_THINKING: level },
      owners.keys(),
      providers,
    )
    active = create(config, fetch)
    protocol = config.protocol
    provider = target
    current = target + '/' + name
    known.add(current)
    return name
  }
  function think(level: string) {
    if (!active) throw new Error('No active model')
    change(provider, current.slice(provider.length + 1), level)
    preferences.set(current, level)
  }
  function switchModel(name: string) {
    return name ? change(provider, name) : change(home, initial)
  }
  function parse(id: string) {
    if (!id || id.includes('://')) throw new Error('Invalid model name')
    const at = id.indexOf('/')
    const prefix = id.slice(0, at)
    return at > 0 && Object.hasOwn(providers, prefix)
      ? { target: prefix, name: id.slice(at + 1) }
      : { target: provider, name: id }
  }
  function select(id: string) {
    if (!id) return switchModel('')
    const { target, name } = parse(id)
    return change(target, name)
  }
  function scope(ids: readonly string[]) {
    const valid = new Map<string, string[]>()
    for (const id of ids) {
      const { target, name } = parse(id)
      const config = configuration(
        { ...env, AICODE_PROVIDER: target, AICODE_MODEL: name },
        owners.keys(),
        providers,
      )
      valid.set(target + '/' + name, levels(config.protocol, name))
    }
    scoped = valid
    for (const id of scoped.keys()) known.add(id)
  }
  function cycle(direction: 1 | -1 = 1) {
    const choices = scoped.size ? [...scoped.keys()] : snapshot().available
    if (!choices.length) throw new Error('No available model')
    const i = choices.indexOf(current)
    const next =
      i < 0
        ? direction === 1
          ? 0
          : choices.length - 1
        : (i + direction + choices.length) % choices.length
    return select(choices[next]!)
  }
  // Named destinations can accept an in-memory credential only when pinned at startup.
  function loginTargets() {
    const choices = new Map<string, string>()
    for (const id of names) {
      const { baseURL, model } = providers[id]!
      if (!official(id) && baseURL && model) choices.set(id, new URL(baseURL).origin)
    }
    return choices
  }
  function login(target: string, key: string) {
    if (!official(target) && !loginTargets().has(target))
      throw new Error('Choose a configured login provider')
    if (!key || key.length > 4096 || (owners.has(key) && owners.get(key) !== target))
      throw new Error('Use a dedicated API key for this provider')
    const field = providers[target]!.key
    const next = { ...env, [field]: key }
    const name =
      target === home ? initial : (suggestedModels(target)[0] ?? providers[target]!.model)
    change(target, name, undefined, next)
    owners.set(key, target)
    env[field] = key
  }
  function detach() {
    active = undefined
    current = ''
  }
  function logout(target: string) {
    if (!Object.hasOwn(providers, target)) throw new Error('Unknown provider')
    const entry = providers[target]!
    delete env[entry.key]
    // Keep the prefix reserved so a stale route can never become a literal on another service.
    if (!official(target)) entry.baseURL = ''
    if (target === 'llama') delete env.AICODE_LLAMA_URL
    const prefix = target + '/'
    for (const id of known) {
      if (!id.startsWith(prefix)) continue
      known.delete(id)
      scoped.delete(id)
    }
    if (provider === target) detach()
  }
  const llama = llamaRouter(env, fetch, {
    check: (id) => checkName(id, owners.keys()),
    use(id) {
      change('llama', id)
    },
    unload(id) {
      if (current === 'llama/' + id) detach()
    },
  })
  if (source.AICODE_MODELS?.trim()) scope(source.AICODE_MODELS.trim().split(/[,\s]+/))
  return {
    model,
    initial,
    switchModel,
    scopedModels() {
      const state = snapshot()
      const choices = new Map<string, string[]>()
      if (state.current) choices.set(state.current, state.levels)
      for (const [id, values] of scoped) choices.set(id, values.slice())
      return choices
    },
    models: {
      registerProvider,
      select,
      snapshot,
      scope,
      cycle,
      think,
      login,
      loginTargets,
      logout,
      llama,
      openRouterAuth: () => openRouterAuth(fetch, (value) => owners.has(value)),
    },
  }
}
