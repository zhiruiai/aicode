import { official } from './credentials.ts'
import { effort, wireProvider } from './thinking.ts'
import type { HttpOptions } from './http.ts'

export const anthropicURL = 'https://api.anthropic.com/v1'
export const openRouterURL = 'https://openrouter.ai/api/v1'

/** Pin both management and inference to the same explicitly configured local server. */
export function llamaURL(value: string | undefined) {
  if (!value) return ''
  const endpoint = URL.parse(value)
  if (
    !endpoint ||
    !/^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::[1-9]\d{0,4})?(?:\/v1)?\/?$/i.test(value)
  )
    throw Error('AICODE_LLAMA_URL requires a loopback HTTP(S) URL with optional /v1')
  if (endpoint.hostname === 'localhost') endpoint.hostname = '127.0.0.1'
  return endpoint.origin + '/v1?autoload=false'
}

export function validate({ baseURL, model, apiKey, timeoutMs }: HttpOptions) {
  if (!model?.trim() || /\p{Cc}/u.test(model)) throw new Error('Invalid model name')
  if (apiKey && !/^[!-~]+$/.test(apiKey)) throw new Error('Invalid model API key')
  if (
    timeoutMs !== undefined &&
    (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647)
  )
    throw new RangeError('Invalid model timeout')
  const endpoint = URL.parse(baseURL)
  if (
    !endpoint ||
    !['https:', 'http:'].includes(endpoint.protocol) ||
    endpoint.username ||
    endpoint.password ||
    endpoint.hash
  )
    throw new Error('Invalid model base URL')
  if (
    apiKey &&
    endpoint.protocol === 'http:' &&
    !['127.0.0.1', '[::1]', 'localhost'].includes(endpoint.hostname)
  )
    throw new Error('Model API keys require HTTPS outside loopback')
  return endpoint
}

const suggestions = {
  deepseek: ['deepseek-flash', 'deepseek-v4-pro'],
  anthropic: ['claude-sonnet-5-5', 'claude-opus-5-5', 'claude-haiku-5-5'],
  openai: ['gpt-5.4', 'gpt-5.4-mini'],
  openrouter: ['openrouter/auto-code', 'openrouter/auto'],
} as const

export function suggestedModels(provider: string): readonly string[] {
  return Object.hasOwn(suggestions, provider)
    ? suggestions[provider as keyof typeof suggestions]
    : []
}

interface Provider {
  key: string
  baseURL: string
  model: string
  messages?: boolean
}

export const providerPrefix = (id: string) => 'AICODE_' + id.toUpperCase().replaceAll('-', '_')

export function namedProvider(
  providers: Record<string, Provider>,
  id: string,
  baseURL: string | undefined,
  model: string,
  apiKey: string | undefined,
  keys: ReadonlySet<string | undefined>,
): Provider {
  const key = providerPrefix(id) + '_API_KEY'
  if (
    !/^[a-z][a-z0-9_-]{0,31}$/.test(id) ||
    id in providers ||
    id === 'prototype' ||
    Object.values(providers).some((entry) => entry.key === key)
  )
    throw Error('AICODE_PROVIDERS requires unique, non-reserved lowercase names')
  if (!baseURL || !/^https?:\/\//i.test(baseURL) || /[\s?#\\]/.test(baseURL))
    throw Error('Set a plain HTTP(S) AICODE_<NAME>_BASE_URL for each named provider')
  if (apiKey && keys.has(apiKey)) throw Error('Use a dedicated API key for each named provider')
  validate({ baseURL, model: id, apiKey })
  return { key, baseURL, model }
}

export function providersFor(env: NodeJS.ProcessEnv) {
  const providers: Record<string, Provider> = {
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
  const aliases = env.AICODE_PROVIDERS?.trim()
  if (!aliases) return providers
  const names = aliases.split(/[,\s]+/)
  const keys = new Set(Object.values(providers).map(({ key }) => env[key]))
  for (const id of names) {
    const prefix = providerPrefix(id)
    const baseURL = env[prefix + '_BASE_URL']
    const apiKey = env[prefix + '_API_KEY']
    providers[id] = namedProvider(
      providers,
      id,
      baseURL,
      env[prefix + '_MODEL'] ?? '',
      apiKey,
      keys,
    )
    keys.add(apiKey)
  }
  for (const id of names) checkName(id, keys)
  return providers
}

export function checkName(model: string, keys: Iterable<string | undefined>) {
  if (!model.isWellFormed() || /[\p{Bidi_Control}\u2028\u2029]/u.test(model))
    throw new Error('Invalid model name')
  for (const key of keys)
    if (key && key.length >= 8 && model.includes(key)) throw new Error('Invalid model name')
}

export function configuration(
  env: NodeJS.ProcessEnv,
  priorKeys: Iterable<string> = [],
  providers = providersFor(env),
) {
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
      'Unknown AICODE_PROVIDER. Choose a built-in provider or a name from AICODE_PROVIDERS.',
    )
  const entry = providers[provider]!
  const apiKey = env[entry.key]
  const model = env.AICODE_MODEL ?? entry.model
  if (!apiKey && official(provider)) throw new Error(`Set ${entry.key}`)
  if (provider === 'llama' && !entry.baseURL) throw new Error('Set AICODE_LLAMA_URL')
  if (provider === 'custom' && !entry.baseURL)
    throw new Error('Set AICODE_MODEL with AICODE_BASE_URL')
  if (!entry.baseURL) throw new Error('Named provider is disabled')
  if (!model) throw new Error('Set AICODE_MODEL')
  checkName(model, [...priorKeys, ...Object.values(providers).map(({ key }) => env[key])])
  const options = { model, baseURL: entry.baseURL, apiKey, thinking: env.AICODE_THINKING }
  const protocol = wireProvider(validate(options), provider === 'anthropic' || !!entry.messages)
  effort(protocol, model, options.thinking)
  return { provider, protocol, options }
}

/** Resolve the same local configuration as modelFromEnv without exposing secrets. */
export function modelInfo(env: NodeJS.ProcessEnv = process.env): {
  provider: string
  model: string
} {
  const { provider, options } = configuration(env)
  return { provider, model: options.model }
}
