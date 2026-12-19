import { createHash, randomBytes } from 'node:crypto'
import { once, addAbortListener } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { resolve } from 'node:path'
import { z } from 'zod'
import { vault as openVault } from './vault.ts'

const endpoint = z
  .string()
  .max(2048)
  .refine((value) => {
    const u = URL.parse(value)
    return u?.protocol === 'https:' && !u.username && !u.password && !/[?#\\\s\p{Cc}]/u.test(value)
  })
const client = z.string().regex(/^[!-~]{1,256}$/)
// Only use endpoints explicitly selected by the operator, never a remote challenge URL.
export const oauth = z
  .strictObject({
    authorizationEndpoint: endpoint,
    tokenEndpoint: endpoint,
    clientId: client.optional(),
    registrationEndpoint: endpoint.optional(),
    storage: z.enum(['windows', 'system']).optional(),
    scope: z
      .string()
      .regex(/^[\x20-\x7e]{1,1024}$/)
      .optional(),
  })
  .refine(
    (o) => !!o.clientId !== !!o.registrationEndpoint,
    'Choose clientId or registrationEndpoint',
  )
  .refine((o) => {
    const origin = URL.parse(o.authorizationEndpoint)?.origin
    return (
      origin === URL.parse(o.tokenEndpoint)?.origin &&
      (!o.registrationEndpoint || origin === URL.parse(o.registrationEndpoint)?.origin)
    )
  }, 'MCP OAuth endpoints must share an HTTPS origin')
export type OAuth = z.infer<typeof oauth>
export const validToken = (value: string) =>
  /^[\w.~+/-]{1,4096}=*$/.test(value) && value.length <= 4096

const registration = z.object({
  client_id: client,
  client_secret: z.never().optional(),
  token_endpoint_auth_method: z.literal('none').optional(),
})
const refreshToken = z.string().regex(/^[\x20-\x7e]{1,4096}$/)
const tokens = z.object({
  access_token: z.string().refine(validToken),
  token_type: z.string().regex(/^bearer$/i),
  expires_in: z.int().nonnegative().optional(),
  refresh_token: refreshToken.optional(),
})

// Registration and both grants share a bounded, single-shot HTTPS exchange.
// Never expose untrusted bodies, form fields or underlying network errors.
async function exchange<T>(
  url: string,
  body: URLSearchParams | string,
  schema: z.ZodType<T>,
  signal: AbortSignal,
  send = fetch,
): Promise<T> {
  signal.throwIfAborted()
  let status: number | undefined
  try {
    const response = await send(url, {
      method: 'POST',
      redirect: 'error',
      credentials: 'omit',
      signal,
      headers: {
        Accept: 'application/json',
        ...(typeof body === 'string' && { 'Content-Type': 'application/json' }),
      },
      body,
    })
    status = response.status
    if (!response.ok || !response.body) await response.body?.cancel()
    else {
      const parts: Uint8Array[] = []
      let length = 0
      for await (const chunk of response.body) {
        length += chunk.byteLength
        if (length > 65536) break
        parts.push(chunk)
      }
      signal.throwIfAborted()
      if (length <= 65536) return schema.parse(JSON.parse(Buffer.concat(parts).toString('utf8')))
    }
  } catch {
    signal.throwIfAborted()
  }
  throw Error(status && status >= 400 ? 'MCP OAuth · HTTP ' + status : 'MCP 授权响应无效')
}

export async function authorize(
  resource: string,
  config: OAuth,
  open: (url: string) => void,
  parent: AbortSignal,
  send = fetch,
  receive?: (id: string, grant: z.infer<typeof tokens>) => Promise<void>,
) {
  const { authorizationEndpoint, tokenEndpoint, clientId, registrationEndpoint, scope } =
    oauth.parse(config)
  const signal = AbortSignal.any([parent, AbortSignal.timeout(180000)])
  signal.throwIfAborted()
  const state = randomBytes(32).toString('base64url')
  const verifier = randomBytes(48).toString('base64url')
  const result = Promise.withResolvers<string>()
  let host = ''
  const server = createServer({ headersTimeout: 5000, requestTimeout: 10000 }, (req, res) => {
    res.setHeader('Content-Type', 'text/plain; charset=utf-8')
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Referrer-Policy', 'no-referrer')
    const url = URL.parse(req.url ?? '', 'http://127.0.0.1')
    if (
      !host ||
      req.headers.host !== host ||
      req.method !== 'GET' ||
      url?.pathname !== '/callback' ||
      url.searchParams.get('state') !== state
    ) {
      res.writeHead(400).end('Invalid login request')
      return
    }
    const code = url.searchParams.get('code')
    if (!code || code.length > 4096 || url.searchParams.has('error')) {
      res.writeHead(400).end('Authorization cancelled')
      result.reject(Error('MCP 授权失败'))
      return
    }
    res.end('Return to AICode to check your connection.')
    result.resolve(code)
  })
  try {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    signal.throwIfAborted()
    host = '127.0.0.1:' + (server.address() as AddressInfo).port
    const redirect_uri = 'http://' + host + '/callback'
    const client_id =
      clientId ??
      (
        await exchange(
          registrationEndpoint!,
          JSON.stringify({
            client_name: 'AICode',
            redirect_uris: [redirect_uri],
            token_endpoint_auth_method: 'none',
            grant_types: ['authorization_code', 'refresh_token'],
            response_types: ['code'],
            ...(scope && { scope }),
          }),
          registration,
          signal,
          send,
        )
      ).client_id
    const params = { client_id, redirect_uri, resource }
    const url = new URL(authorizationEndpoint)
    url.search = new URLSearchParams({
      ...params,
      response_type: 'code',
      state,
      ...(scope ? { scope } : {}),
      code_challenge_method: 'S256',
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    }).toString()
    using _abort = addAbortListener(signal, () => result.reject(signal.reason))
    open(url.href)
    const code = await result.promise
    const grant = await exchange(
      tokenEndpoint,
      new URLSearchParams({
        ...params,
        code,
        code_verifier: verifier,
        grant_type: 'authorization_code',
      }),
      tokens,
      signal,
      send,
    )
    await receive?.(client_id, grant)
    return grant.access_token
  } finally {
    server.close()
    server.closeAllConnections()
  }
}

/** A grant stays bound to one configured workspace, resource and authorization server. */
export function account(root: string, name: string, resource: string, config: OAuth) {
  const vault = config.storage && openVault(config.storage)
  const slot =
    'mcp-' +
    createHash('sha256')
      .update(JSON.stringify([resolve(root), name, resource, config]))
      .digest('hex')
  return {
    saved: !!vault,
    forget: () => vault?.remove(slot),
    async login(open: (url: string) => void, signal: AbortSignal) {
      let id: string
      let access = ''
      let refresh: string | undefined
      let renewAt = 0
      let pending: Promise<string> | undefined

      async function accept(clientId: string, grant: z.infer<typeof tokens>) {
        id = clientId
        const lifetime = (grant.expires_in ?? Infinity) * 1000
        const margin = refresh || grant.refresh_token ? Math.min(30000, lifetime / 10) : 0
        renewAt = Date.now() + lifetime - margin
        access = grant.access_token
        if (grant.refresh_token && grant.refresh_token !== refresh) {
          refresh = grant.refresh_token
          await vault?.save(slot, Buffer.from(id + '\n' + refresh).toString('base64url'))
        }
      }

      async function renew(signal: AbortSignal) {
        if (!refresh) throw Error('MCP 令牌已失效，请使用 /mcp 重新登录')
        const grant = await exchange(
          config.tokenEndpoint,
          new URLSearchParams({
            grant_type: 'refresh_token',
            refresh_token: refresh,
            client_id: id,
            resource,
          }),
          tokens,
          signal,
        )
        await accept(id, grant)
        return access
      }

      const saved = await vault?.read(slot)
      signal.throwIfAborted()
      if (saved) {
        const [clientId, token, ...rest] = Buffer.from(saved, 'base64url')
          .toString('utf8')
          .split('\n')
        if (
          rest.length ||
          !client.safeParse(clientId).success ||
          !refreshToken.safeParse(token).success
        )
          throw Error('MCP 已保存的授权无效，请清除后重新登录')
        id = clientId!
        refresh = token
        await renew(AbortSignal.any([signal, AbortSignal.timeout(30000)]))
      } else {
        await authorize(resource, config, open, signal, fetch, accept)
      }
      return {
        async get(signal: AbortSignal) {
          signal.throwIfAborted()
          if (pending) return pending
          if (Date.now() < renewAt) return access
          return (pending = renew(signal).finally(() => {
            pending = undefined
          }))
        },
        invalidate(sent?: string) {
          if (access === sent) renewAt = 0
        },
        async closing() {
          await pending?.catch(() => {})
          return access
        },
      }
    },
  }
}
export type Credential = string | Awaited<ReturnType<ReturnType<typeof account>['login']>>
