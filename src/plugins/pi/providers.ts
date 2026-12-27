import { z } from 'zod'
import type { ModelSelection } from '../model/index.ts'
import { providerPrefix } from '../model/config.ts'

// Accept only declarative transports. Never silently drop auth or custom wire behavior.
const providerConfig = z.strictObject({
  name: z.string().optional(),
  baseUrl: z.string(),
  api: z.enum(['openai-completions', 'anthropic-messages']),
  authHeader: z.literal(true).optional(),
  apiKey: z.string().optional(),
  models: z
    .array(
      z.strictObject({
        type: z.literal('chat').optional(),
        id: z.string().min(1).max(256),
        name: z.string().optional(),
        reasoning: z.boolean().optional(),
        input: z.array(z.string()).optional(),
        cost: z.unknown().optional(),
        contextWindow: z.number().optional(),
        maxTokens: z.number().optional(),
      }),
    )
    .min(1)
    .max(256),
})

// Both loaders stage registrations until every trusted factory has run.
// Close the registry before session hooks or RPC requests can select a model.
export function providerRegistry(models?: ModelSelection) {
  const providers = new Map<string, unknown>()
  let loading = true
  return {
    registerProvider(name: string, config: unknown) {
      if (!loading || !models || typeof name !== 'string' || providers.has(name))
        throw Error('Expected a unique Pi provider at TUI or RPC startup')
      providers.set(name, config)
    },
    unregisterProvider(name: string) {
      if (!loading) throw Error('Pi providers are fixed after startup')
      providers.delete(name)
    },
    finish(): string[] {
      loading = false
      if (!models) return []
      const registeredModels: string[] = []
      for (const [name, config] of providers) {
        const parsed = providerConfig.safeParse(config)
        if (!parsed.success || (parsed.data.api === 'anthropic-messages' && parsed.data.authHeader))
          throw Error('Unsupported Pi provider configuration')
        const { api, baseUrl, apiKey, models: catalog } = parsed.data
        let key: string | undefined
        if (apiKey !== undefined) {
          const field = providerPrefix(name) + '_API_KEY'
          const ref = [field, field.slice(7)].find(
            (k) => apiKey === '$' + k || apiKey === '${' + k + '}',
          )
          key = ref ? process.env[ref] : undefined
          if (!key) throw Error('Expected a dedicated Pi provider API key reference')
        }
        registeredModels.push(
          ...models.registerProvider(
            name,
            baseUrl,
            catalog.map((m) => m.id),
            api === 'anthropic-messages',
            key,
          ),
        )
      }
      providers.clear()
      return registeredModels
    },
  }
}
