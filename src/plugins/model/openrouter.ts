import { createHash, randomBytes } from 'node:crypto'
import { jsonOnce } from './http.ts'

export const openRouterURL = 'https://openrouter.ai/api/v1'

/** OpenRouter's headless PKCE flow returns a single-use code in the browser. */
export function openRouterAuth(fetch: typeof globalThis.fetch, known: (value: string) => boolean) {
  const verifier = randomBytes(32).toString('base64url')
  const url = new URL('https://openrouter.ai/auth')
  url.searchParams.set('code_challenge', createHash('sha256').update(verifier).digest('base64url'))
  url.searchParams.set('code_challenge_method', 'S256')
  url.searchParams.set('key_label', 'AICode')
  let used = false
  return {
    url: url.href,
    async exchange(code: string, parent?: AbortSignal) {
      if (used || !/^[!-~]{1,2048}$/.test(code) || code.startsWith('sk-') || known(code))
        throw Error('请使用浏览器显示的一次性 OpenRouter 授权码')
      used = true
      const timer = AbortSignal.timeout(30_000)
      const signal = parent ? AbortSignal.any([parent, timer]) : timer
      try {
        const result = await jsonOnce(fetch, openRouterURL + '/auth/keys', {
          signal,
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ code, code_verifier: verifier, code_challenge_method: 'S256' }),
        })
        if (
          result &&
          typeof result === 'object' &&
          'key' in result &&
          typeof result.key === 'string' &&
          /^sk-or-v1-[a-f0-9]{64}$/.test(result.key)
        )
          return result.key
      } catch {
        signal.throwIfAborted()
      }
      throw Error('OpenRouter 授权失败，请重新发起登录')
    },
  }
}
