import type { Context } from 'cordis'
import { z } from 'zod'
import { defineTool } from '../../contracts.ts'
import { clip, pageEnd } from '../../shared.ts'
import { maxBytes, RpcError } from '../stdio.ts'

const uri = z
  .string()
  .max(2048)
  .regex(/^(?!ui:)[a-z][a-z0-9+.-]*:[^\s\p{C}]+$/iu)
export const resourceScope = z.union([z.boolean(), z.array(uri).min(1).max(128)])

interface Source {
  scope: true | string[]
  timeoutMs?: number
  request(method: string, params: object, signal: AbortSignal): Promise<unknown>
}

export const serverName = z.string().regex(/^[\w-]{1,64}$/)
const cursor = z.string().max(1024)
const offset = z.int().min(0).max(maxBytes).optional()
const query = z.strictObject({ server: serverName.optional(), cursor: cursor.optional(), offset })
const complete = z.literal('complete').optional()
const metadata = z.object({
  name: z.string(),
  title: z.string().optional(),
  description: z.string().optional(),
  mimeType: z.string().optional(),
  size: z.int().nonnegative().optional(),
})
const page = z.object({ resultType: complete, nextCursor: cursor.optional() })
// Bound malformed arrays before collecting validation errors for every entry.
const records = z.array(z.unknown()).max(4096)
const resources = page.extend({
  resources: records.pipe(z.array(metadata.extend({ uri: z.string() }))),
})
const templates = page.extend({
  resourceTemplates: records.pipe(z.array(metadata.extend({ uriTemplate: z.string() }))),
})
const part = z.object({ uri: z.string(), mimeType: z.string().optional() })
const contents = z.object({
  resultType: complete,
  contents: records.pipe(
    z.array(z.union([part.extend({ text: z.string() }), part.extend({ blob: z.string() })])),
  ),
})

// Resource identifiers stay opaque. Only the selected MCP server resolves them.
function allowed(scope: Source['scope'], value: string, mimeType?: string) {
  return (
    (scope === true || scope.includes(value)) &&
    uri.safeParse(value).success &&
    !/^text\/html\s*;.*\bprofile\s*=\s*"?mcp-app\b/i.test(mimeType ?? '')
  )
}

function resourceTools(servers: Map<string, Source>) {
  const access = { access: 'read', requiresApproval: true } as const
  function lookup(name: string) {
    const source = servers.get(name)
    if (!source) throw Error('MCP resource server unavailable')
    return source
  }

  function list(template: boolean) {
    const key = template ? 'resourceTemplates' : 'resources'
    const method = template ? 'resources/templates/list' : 'resources/list'
    return defineTool({
      ...access,
      name: template ? 'list_mcp_resource_templates' : 'list_mcp_resources',
      description:
        'List MCP ' +
        (template ? 'URI templates' : 'resources') +
        '. Omit server for all, or specify one server for one page. Continue with nextCursor as cursor or pass resume arguments.',
      schema: query,
      async run({ server, cursor, offset = 0 }, { signal }) {
        if (!server && (cursor !== undefined || offset)) throw Error('Pagination requires server')
        const sources = server ? [[server, lookup(server)] as const] : [...servers]
        const items: object[] = []
        const output = (extra?: object) => JSON.stringify({ server, [key]: items, ...extra })
        // Leave room for a JSON-escaped cursor under the toolkit's 24k character limit.
        let remaining = 16000
        let pages = 0
        for (const [name, source] of sources) {
          if (template && source.scope !== true) continue
          const deadline = AbortSignal.any([signal, AbortSignal.timeout(source.timeoutMs ?? 30000)])
          const seen = new Set<string>()
          do {
            const resume = (offset: number) =>
              output({ truncated: true, resume: { server: name, cursor, offset } })
            if (++pages > 32) return resume(0)
            let raw: unknown
            try {
              raw = await source.request(method, { cursor }, deadline)
            } catch (error) {
              if (template && error instanceof RpcError && error.cause === -32601) {
                cursor = undefined
                break
              }
              throw error
            }
            const result = template ? templates.parse(raw) : resources.parse(raw)
            const entries = 'resources' in result ? result.resources : result.resourceTemplates
            for (let i = offset; i < entries.length; i++) {
              const entry = entries[i]!
              const value = 'uri' in entry ? entry.uri : entry.uriTemplate
              if (!allowed(source.scope, value, entry.mimeType)) continue
              const item = {
                server: name,
                [template ? 'uriTemplate' : 'uri']: value,
                name: clip(entry.name, 160),
                title: entry.title && clip(entry.title, 160),
                description: entry.description && clip(entry.description, 512),
                mimeType: entry.mimeType && clip(entry.mimeType, 128),
                size: entry.size,
              }
              remaining -= JSON.stringify(item).length + 1
              if (remaining < 0) return resume(i)
              items.push(item)
            }
            const next = result.nextCursor
            if (next !== undefined && (next === cursor || seen.has(next)))
              throw Error('Repeated MCP resource cursor')
            if (server) return output({ nextCursor: next })
            cursor = next
            if (cursor !== undefined) seen.add(cursor)
          } while (cursor !== undefined)
        }
        return output()
      },
    })
  }

  return [
    list(false),
    list(true),
    defineTool({
      ...access,
      name: 'read_mcp_resource',
      description: 'Read text by MCP server and resource URI. Continue large results with offset.',
      schema: z.strictObject({ server: serverName, uri, offset }),
      async run({ server, uri, offset = 0 }, { signal }) {
        const source = lookup(server)
        if (!allowed(source.scope, uri)) throw Error('MCP resource unavailable')
        const result = contents.parse(await source.request('resources/read', { uri }, signal))
        const text = result.contents
          .filter((item) => allowed(source.scope, item.uri, item.mimeType))
          .map((item) => ('text' in item ? item.text : '[Binary resource omitted]'))
          .join('\n')
        if (!text) return 'MCP resource has no text'
        const end = pageEnd(text, offset, 20000)
        return (
          text.slice(offset, end).toWellFormed() + (end < text.length ? '\nNext offset=' + end : '')
        )
      },
    }),
  ]
}

// Share Pi's three tool names within one toolkit. Each connection owns only its own entry.
const registries = new WeakMap<
  Context['tools'],
  {
    servers: Map<string, Source>
    remove: (() => void)[]
  }
>()

export function exposeResources(tools: Context['tools'], name: string, source: Source) {
  let registry = registries.get(tools)
  if (!registry) {
    const servers = new Map<string, Source>()
    const remove: (() => void)[] = []
    try {
      for (const tool of resourceTools(servers)) remove.push(tools.add(tool))
    } catch (error) {
      for (const dispose of remove) dispose()
      throw error
    }
    registry = { servers, remove }
    registries.set(tools, registry)
  }
  const { servers, remove } = registry
  if (servers.has(name)) throw Error('Duplicate MCP resource server: ' + name)
  servers.set(name, source)
  return () => {
    if (servers.get(name) !== source) return
    servers.delete(name)
    if (servers.size) return
    for (const dispose of remove) dispose()
    registries.delete(tools)
  }
}
