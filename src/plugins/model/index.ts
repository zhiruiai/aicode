import type { Model } from '../../contracts.ts'
import { anthropicModel, anthropicURL, type AnthropicOptions } from './anthropic.ts'
import { chatModel, type ChatOptions } from './chat.ts'
import { validate } from './http.ts'
import { effort, levels, wireProvider } from './thinking.ts'
import { llamaRouter, llamaURL } from './llama.ts'
import { official } from './credentials.ts'
import { openRouterAuth, openRouterURL } from './openrouter.ts'
export { withStoredCredential } from './credentials.ts'
export { anthropicModel, chatModel, type AnthropicOptions, type ChatOptions }

const suggestions = {
  deepseek: ['deepseek-flash', 'deepseek-v4-pro'],
  anthropic: ['claude-sonnet-5-5', 'claude-opus-5-5', 'claude-haiku-5-5'],
  openai: ['gpt-5.4', 'gpt-5.4-mini'],
  openrouter: ['openrouter/auto-code', 'openrouter/auto'],
  custom: [],
  llama: [],
} as const
type Provider = keyof typeof suggestions

function providersFor(env: NodeJS.ProcessEnv) {
  return {
    deepseek: {
      key: 'DEEPSEEK_API_KEY',
      baseURL: 'https://api.deepseek.com',
      model: suggestions.deepseek[0],
    },
    openai: { key: 'OPENAI_API_KEY', baseURL: 'https://api.openai.com/v1', model: '' },
    openrouter: {
      key: 'OPENROUTER_API_KEY',
      baseURL: openRouterURL,
      model: suggestions.openrouter[0],
    },
    anthropic: { key: 'ANTHROPIC_API_KEY', baseURL: anthropicURL, model: suggestions.anthropic[0] },
    custom: { key: 'AICODE_API_KEY', baseURL: env.AICODE_BASE_URL ?? '', model: '' },
    llama: { key: 'AICODE_LLAMA_API_KEY', baseURL: llamaURL(env.AICODE_LLAMA_URL), model: '' },
  }
}

function checkName(model: string, keys: Iterable<string | undefined>) {
  if (!model.isWellFormed() || /[\p{Bidi_Control}\u2028\u2029]/u.test(model))
    throw new Error('Invalid model name')
  for (const key of keys)
    if (key && key.length >= 8 && model.includes(key)) throw new Error('Invalid model name')
}

function configuration(env: NodeJS.ProcessEnv, priorKeys: Iterable<string> = []) {
  const providers = providersFor(env)
  let provider = env.AICODE_PROVIDER ?? (env.AICODE_BASE_URL ? 'custom' : undefined)
  if (!provider) {
    const candidates = Object.entries(providers).filter(
      ([name, { key }]) => official(name) && env[key],
    )
    if (candidates.length > 1)
      throw new Error('Multiple keys found. Set AICODE_PROVIDER explicitly.')
    provider = candidates[0]?.[0] ?? (env.AICODE_LLAMA_URL ? 'llama' : undefined)
  }
  if (!provider)
    throw new Error(
      'Set DEEPSEEK_API_KEY, ANTHROPIC_API_KEY, OPENROUTER_API_KEY, or AICODE_MODEL and either OPENAI_API_KEY or AICODE_BASE_URL',
    )
  if (!Object.hasOwn(providers, provider))
    throw new Error(
      'Unknown AICODE_PROVIDER. Choose deepseek, openai, openrouter, anthropic, llama or custom.',
    )
  const entry = providers[provider as keyof typeof providers]
  const apiKey = env[entry.key]
  const model = env.AICODE_MODEL ?? entry.model
  if (!apiKey && official(provider)) throw new Error(`Set ${entry.key}`)
  if (provider === 'llama' && !entry.baseURL) throw new Error('Set AICODE_LLAMA_URL')
  if (!entry.baseURL) throw new Error('Set AICODE_MODEL with AICODE_BASE_URL')
  if (!model) throw new Error('Set AICODE_MODEL')
  checkName(model, [...priorKeys, ...Object.values(providers).map(({ key }) => env[key])])
  const options = { model, baseURL: entry.baseURL, apiKey, thinking: env.AICODE_THINKING }
  const protocol = wireProvider(validate(options), provider === 'anthropic')
  effort(protocol, model, options.thinking)
  return { provider: provider as Provider, protocol, options }
}

function create(
  { provider, options }: ReturnType<typeof configuration>,
  fetch?: typeof globalThis.fetch,
) {
  return (provider === 'anthropic' ? anthropicModel : chatModel)({ ...options, fetch })
}

/** Resolve the same local configuration as modelFromEnv without exposing secrets. */
export function modelInfo(env: NodeJS.ProcessEnv = process.env): {
  provider: string
  model: string
} {
  const { provider, options } = configuration(env)
  return { provider, model: options.model }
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
  const startup = configuration(source)
  const { provider: home, options } = startup
  const initial = options.model
  const providers = providersFor(source)
  const env: NodeJS.ProcessEnv = {
    AICODE_BASE_URL: source.AICODE_BASE_URL,
    AICODE_LLAMA_URL: source.AICODE_LLAMA_URL,
  }
  const names = Object.keys(providers) as Provider[]
  const owners = new Map<string, Provider>()
  for (const id of names) {
    const { key } = providers[id]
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
  let scoped: string[] = []
  function snapshot() {
    const available = new Set(known)
    const configured = names.filter((id) =>
      id === 'custom'
        ? env.AICODE_BASE_URL
        : id === 'llama'
          ? env.AICODE_LLAMA_URL
          : env[providers[id].key],
    )
    for (const provider of configured)
      for (const name of suggestions[provider]) available.add(provider + '/' + name)
    return {
      current,
      available: [...available],
      scope: scoped.slice(),
      providers: configured,
      thinking: preferences.get(current) ?? 'default',
      levels: current ? levels(protocol, current.slice(provider.length + 1)) : [],
    }
  }
  function change(
    target: Provider,
    name: string,
    level = preferences.get(target + '/' + name),
    credentials = env,
  ) {
    const config = configuration(
      { ...credentials, AICODE_PROVIDER: target, AICODE_MODEL: name, AICODE_THINKING: level },
      owners.keys(),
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
      ? { target: prefix as Provider, name: id.slice(at + 1) }
      : { target: provider, name: id }
  }
  function select(id: string) {
    if (!id) return switchModel('')
    const { target, name } = parse(id)
    return change(target, name)
  }
  function scope(ids: readonly string[]) {
    const valid = ids.map((id) => {
      const { target, name } = parse(id)
      configuration({ ...env, AICODE_PROVIDER: target, AICODE_MODEL: name }, owners.keys())
      return target + '/' + name
    })
    scoped = [...new Set(valid)]
    for (const id of scoped) known.add(id)
  }
  function cycle(direction: 1 | -1 = 1) {
    const choices = scoped.length ? scoped : snapshot().available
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
  function login(target: string, key: string) {
    if (!official(target)) throw new Error('Choose an official provider')
    if (!key || key.length > 4096 || (owners.has(key) && owners.get(key) !== target))
      throw new Error('Use a dedicated API key for this provider')
    const id = target as Provider
    const field = providers[id].key
    const next = { ...env, [field]: key }
    const name = id === home ? initial : suggestions[id][0]!
    change(id, name, undefined, next)
    owners.set(key, id)
    env[field] = key
  }
  function detach() {
    active = undefined
    current = ''
  }
  function logout(target: string) {
    if (!Object.hasOwn(providers, target)) throw new Error('Unknown provider')
    delete env[providers[target as Provider].key]
    if (target === 'custom') delete env.AICODE_BASE_URL
    if (target === 'llama') delete env.AICODE_LLAMA_URL
    const prefix = target + '/'
    for (const id of known) if (id.startsWith(prefix)) known.delete(id)
    scoped = scoped.filter((id) => !id.startsWith(prefix))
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
    models: {
      select,
      snapshot,
      scope,
      cycle,
      think,
      login,
      logout,
      llama,
      openRouterAuth: () => openRouterAuth(fetch, (value) => owners.has(value)),
    },
  }
}
