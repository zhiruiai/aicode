import { z } from 'zod'
import { jsonOnce, validate } from './http.ts'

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

const catalogue = z.object({
  data: z
    .array(
      z.object({
        id: z
          .string()
          .min(1)
          .max(512)
          .refine(
            (id) => id.trim() === id && !/[\p{Cc}\p{Bidi_Control}\u2028\u2029]|:\/\//u.test(id),
          ),
        status: z.object({
          value: z.enum(['unloaded', 'loading', 'loaded', 'sleeping', 'downloading', 'incomplete']),
        }),
      }),
    )
    .max(2048),
})

interface Selector {
  check(id: string): void
  use(id: string): void
  unload(id: string): void
}

export function llamaRouter(
  env: NodeJS.ProcessEnv,
  fetch: typeof globalThis.fetch,
  selector: Selector,
) {
  async function request(path: string, parent?: AbortSignal, model?: string) {
    const baseURL = llamaURL(env.AICODE_LLAMA_URL)
    if (!baseURL) throw Error('请先设置回环服务 AICODE_LLAMA_URL')
    const apiKey = env.AICODE_LLAMA_API_KEY
    const { origin } = validate({ baseURL, model: 'llama', apiKey })
    const timeout = AbortSignal.timeout(model ? 60_000 : 10_000)
    const signal = parent ? AbortSignal.any([timeout, parent]) : timeout
    const headers = new Headers({ accept: 'application/json' })
    if (apiKey) headers.set('authorization', 'Bearer ' + apiKey)
    if (model) headers.set('content-type', 'application/json')
    return jsonOnce(fetch, origin + path, {
      method: model ? 'POST' : 'GET',
      headers,
      signal,
      body: model ? JSON.stringify({ model }) : undefined,
    })
  }
  async function list(signal?: AbortSignal) {
    const result = catalogue.safeParse(await request('/models', signal))
    if (!result.success) throw Error('无效的 llama.cpp 路由模型列表')
    const ids = new Set<string>()
    return result.data.data.map(({ id, status }) => {
      if (ids.has(id)) throw Error('llama.cpp 模型名称重复')
      ids.add(id)
      selector.check(id)
      return { id, status: status.value }
    })
  }
  async function run(op: 'load' | 'unload' | 'use', id: string, signal?: AbortSignal) {
    const entry = (await list(signal)).find((item) => item.id === id)
    signal?.throwIfAborted()
    if (!entry) throw Error('未找到指定的 llama.cpp 模型')
    const ready = entry.status === 'loaded' || entry.status === 'sleeping'
    if (op === 'use' && ready) return selector.use(id)
    if (!(op === 'load' && entry.status === 'unloaded') && !(op === 'unload' && ready))
      throw Error('当前模型状态不支持该操作，请用 /llama list 查看')
    const response = await request(
      op === 'load' ? '/models/load' : '/models/unload?wait=1',
      signal,
      id,
    )
    if (!z.object({ success: z.literal(true) }).safeParse(response).success)
      throw Error('llama.cpp 未确认操作成功')
    if (op === 'unload') selector.unload(id)
  }
  return { list, run }
}
