import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { stripTypeScriptTypes } from 'node:module'
import type { AddressInfo } from 'node:net'
import { ZodError } from 'zod'

export class HttpError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

async function assets(base: string) {
  const load = (name: string) => readFile(new URL('./' + name, base), 'utf8')
  const script = base.endsWith('.ts')
    ? stripTypeScriptTypes(await load('client.ts'))
    : await load('client.js')
  return new Map<string, [string, string]>([
    ['/', ['text/html', await load('index.html')]],
    ['/aicode.svg', ['image/svg+xml', await load('../../../assets/aicode.svg')]],
    ['/style.css', ['text/css', await load('style.css')]],
    ['/client.js', ['text/javascript', script]],
  ])
}

async function readBody(req: IncomingMessage) {
  if (req.headers['content-type'] !== 'application/json') throw new HttpError(415, 'Expected JSON')
  const parts: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > 256 * 1024) throw new HttpError(413, 'Request exceeds 256 KiB')
    parts.push(chunk)
  }
  try {
    return JSON.parse(Buffer.concat(parts).toString('utf8')) as unknown
  } catch {
    throw new HttpError(400, 'Invalid JSON')
  }
}

type Action = (path: string, data: unknown, res: ServerResponse) => Promise<unknown>

export async function serve(action: Action, base = import.meta.url) {
  const host = '127.0.0.1'
  const secret = randomBytes(32).toString('hex')
  const files = await assets(base)
  let authority = ''
  const server = createServer(
    { requestTimeout: 15000, headersTimeout: 10000 },
    async (req, res) => {
      const path = req.url ?? ''
      res.setHeader('Cache-Control', 'no-store')
      res.setHeader('Referrer-Policy', 'no-referrer')
      res.setHeader('X-Content-Type-Options', 'nosniff')
      res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
      res.setHeader(
        'Content-Security-Policy',
        "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
      )
      res.setHeader('Content-Type', 'application/json; charset=utf-8')
      try {
        if (!authority || req.headers.host !== authority) throw new HttpError(403, 'Bad host')
        const file = files.get(path)
        if (req.method === 'GET' && file) {
          res.setHeader('Content-Type', file[0] + '; charset=utf-8')
          res.end(file[1])
          return
        }
        if (
          req.method !== 'POST' ||
          req.headers.origin !== 'http://' + authority ||
          req.headers.authorization !== 'Bearer ' + secret
        )
          throw new HttpError(403, 'Access denied')
        const result = await action(path, await readBody(req), res)
        if (!res.writableEnded) res.end(JSON.stringify(result ?? {}))
      } catch (e) {
        if (res.headersSent) {
          res.end()
          return
        }
        res.statusCode = e instanceof HttpError ? e.status : e instanceof ZodError ? 400 : 500
        res.end(JSON.stringify({ error: e instanceof HttpError ? e.message : 'Request failed' }))
      }
    },
  )
  server.listen(0, host)
  await once(server, 'listening')
  authority = host + ':' + (server.address() as AddressInfo).port
  return {
    url: 'http://' + authority + '/#' + secret,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      }),
  }
}
