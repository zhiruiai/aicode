import { pathToFileURL } from 'node:url'
import { version as packageVersion } from '../../version.ts'
import type { Fiber } from 'cordis'
import { z } from 'zod'
import type { Tool } from '../../contracts.ts'
import type { Plugin } from '../../core/index.ts'
import { commandTool } from '../command.ts'
import { RpcError, type ServerMessage, stdioConfig } from '../stdio.ts'
import { stdio } from './stdio.ts'
import { httpConfig, streamable } from './http.ts'
import { account, validToken, type Credential, type OAuth } from './oauth.ts'
import { exposeResources, resourceScope, serverName } from './resources.ts'

function qualify(server: string, name: string) {
  return `mcp__${server}__${name.replaceAll('.', '_')}`
}

const fields = {
  name: serverName,
  shareRoot: z.boolean().optional(),
  resources: resourceScope.optional(),
  tools: z
    .array(z.string().regex(/^[\w.-]+$/))
    .max(128)
    .default([]),
}
export const mcpConfig = z
  .union([stdioConfig.extend(fields), httpConfig.extend(fields)])
  .superRefine(({ name, tools, resources }, ctx) => {
    if (!tools.length && !resources)
      ctx.addIssue({ code: 'custom', message: 'Select MCP tools or resources' })
    const qualified = new Set<string>()
    for (const tool of tools) {
      const label = qualify(name, tool)
      if (qualified.has(label))
        ctx.addIssue({ code: 'custom', message: `Duplicate MCP tool: ${label}` })
      if (label.length > 64)
        ctx.addIssue({
          code: 'custom',
          message: 'MCP tool name including namespace exceeds 64 characters',
        })
      qualified.add(label)
    }
  })
export type McpServer = z.input<typeof mcpConfig>
export type McpOptions = McpServer & { root: string }
type Client = ReturnType<typeof stdio> | ReturnType<typeof streamable>

const version = '2026-07-28'
const clientInfo = { name: 'aicode', version: packageVersion }
const metadata = {
  'io.modelcontextprotocol/protocolVersion': version,
  'io.modelcontextprotocol/clientCapabilities': {},
  'io.modelcontextprotocol/clientInfo': clientInfo,
}
const server = z.object({
  capabilities: z.object({
    tools: z.object({ listChanged: z.boolean().optional() }).optional(),
    resources: z.object({}).optional(),
  }),
})

async function initialize(client: Client, shareRoot: boolean | undefined, signal?: AbortSignal) {
  const hello = await client.request(
    'initialize',
    {
      protocolVersion: '2025-11-25',
      capabilities: shareRoot ? { roots: {} } : {},
      clientInfo,
    },
    signal,
  )
  const info = server
    .extend({ protocolVersion: z.enum(['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']) })
    .parse(hello)
  if ('initialized' in client) await client.initialized(info.protocolVersion, signal)
  else client.send({ method: 'notifications/initialized' })
  return { _meta: undefined, capabilities: info.capabilities }
}

async function negotiate(client: Client, shareRoot: boolean | undefined, signal?: AbortSignal) {
  let discovery: unknown
  try {
    if ('initialized' in client) return initialize(client, shareRoot, signal)
    discovery = await client.request('server/discover', { _meta: metadata }, signal, 2000)
  } catch (error) {
    signal?.throwIfAborted()
    // Servers predating per-request versioning reject or ignore the probe.
    const legacy =
      error instanceof RpcError
        ? error.cause !== -32022
        : error instanceof DOMException && error.name === 'TimeoutError'
    if (!legacy) throw error
    return initialize(client, shareRoot, signal)
  }
  const info = server.extend({ supportedVersions: z.array(z.string()) }).parse(discovery)
  if (!info.supportedVersions.includes(version)) throw new Error('Unsupported MCP protocol version')
  return { _meta: metadata, capabilities: info.capabilities }
}

const page = z.object({
  tools: z.array(
    z.object({
      name: z.string(),
      description: z.string().optional(),
      inputSchema: z.looseObject({ type: z.literal('object') }),
    }),
  ),
  nextCursor: z.string().optional(),
})
const result = z.object({
  resultType: z.literal('complete').optional(),
  content: z.array(z.object({ type: z.string(), text: z.string().optional() })),
  structuredContent: z.unknown().optional(),
  isError: z.boolean().optional(),
})

function readOutput(value: unknown) {
  const reply = result.parse(value)
  const text = reply.content
    .filter((part) => part.type === 'text')
    .map((part) => part.text)
    .join('\n')
  const output = text || JSON.stringify(reply.structuredContent)
  if (reply.isError) throw new Error(output || 'MCP tool failed')
  return output || 'MCP tool completed without text output'
}

/** Private client for fixed tools. Never expose discovery, workspace roots or model tools. */
export async function privateTools(client: Client, signal?: AbortSignal) {
  const { capabilities } = await initialize(client, false, signal)
  if (!capabilities.tools) throw Error('Server does not offer MCP tools')
  return async (name: string, args: object, signal?: AbortSignal) =>
    readOutput(await client.request('tools/call', { name, arguments: args }, signal))
}

/** Make a single anonymous MCP call after approval, without discovering tools or sharing roots. */
export async function callPublicTool(url: string, name: string, args: object, signal: AbortSignal) {
  const client = streamable(httpConfig.parse({ url }))
  try {
    const call = await privateTools(client, signal)
    return await call(name, args, signal)
  } finally {
    await client.close()
  }
}

async function discover(
  client: Client,
  config: z.output<typeof mcpConfig>,
  _meta?: typeof metadata,
  signal?: AbortSignal,
) {
  const timeout = AbortSignal.timeout(config.timeoutMs ?? 30_000)
  const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout
  const tools = new Map<string, Tool>()
  const cursors = new Set<string>()
  let cursor: string | undefined
  while (tools.size < config.tools.length) {
    const list = page.parse(await client.request('tools/list', { _meta, cursor }, deadline))
    for (const { name, description, inputSchema } of list.tools) {
      if (!config.tools.includes(name)) continue
      if (tools.has(name)) throw new Error(`Duplicate MCP tool: ${name}`)
      tools.set(name, {
        name: qualify(config.name, name),
        description: description ?? name,
        parameters: inputSchema,
        access: 'exec',
        async execute(raw, { signal }) {
          if (!raw || Array.isArray(raw) || typeof raw !== 'object')
            throw new Error('Expected MCP arguments object')
          return readOutput(
            await client.request('tools/call', { _meta, name, arguments: raw }, signal),
          )
        },
      })
    }
    cursor = list.nextCursor
    if (cursor === undefined) break
    if (cursors.has(cursor) || cursors.size >= 31) throw new Error('MCP pagination limit reached')
    cursors.add(cursor)
  }
  return tools
}

export interface McpControl {
  name: string
  tools: readonly string[]
  enabled: boolean
  stale?: boolean
  exposed: readonly string[]
  endpoint?: string
  auth?: 'bearer' | OAuth
  toggle(tool: string): boolean
  change(
    action: 'enable' | 'disable' | 'reconnect' | 'forget',
    signal?: AbortSignal,
    credential?: string | ((url: string) => void),
  ): Promise<void>
}
declare module 'cordis' {
  interface Events {
    'mcp/list'(servers: McpControl[]): void
  }
}

export function mcp(input: McpOptions): Plugin {
  const { root, ...rest } = input
  const config = { ...mcpConfig.parse(rest), root: z.string().min(1).parse(root) }
  const names = config.resources ? [...config.tools, '@resources'] : config.tools
  const remote = 'url' in config ? config : undefined
  const inject = ['policy', 'tools']
  return {
    name: 'mcp-' + config.name,
    inject,
    async apply(ctx) {
      const hidden = new Set<string>()
      const identity =
        remote?.auth && remote.auth !== 'bearer'
          ? account(root, config.name, remote.url, remote.auth)
          : undefined
      const shutdown = new AbortController()
      if (identity) ctx.effect(() => () => shutdown.abort())
      const requirePermission = () => {
        if (!ctx.policy.allows(commandTool(config.root)))
          throw new Error('MCP server requires exec permission')
      }
      let token: Credential | undefined
      let toggle: ((tool: string) => boolean) | undefined
      const visible = new Map<string, () => void>()
      let stale = false
      const connection = (signal?: AbortSignal): Plugin => ({
        name: 'mcp-connection-' + config.name,
        inject,
        async apply(child) {
          signal?.throwIfAborted()
          requirePermission()
          let timer: NodeJS.Timeout | undefined
          let closed = false
          let rootUri: string | undefined
          let watch = false
          const receive: ServerMessage = (method, request) => {
            if (closed) return
            if (request && method === 'roots/list' && rootUri) return { roots: [{ uri: rootUri }] }
            if (!request && method === 'notifications/tools/list_changed' && watch && !timer)
              timer = setTimeout(refresh, 250)
            return undefined
          }
          const client =
            'url' in config ? streamable(config, token, receive) : stdio(config, receive)
          child.effect(() => client.close)
          child.effect(() => () => {
            closed = true
            clearTimeout(timer)
            toggle = undefined
            for (const remove of visible.values()) remove()
            visible.clear()
          })
          const { _meta, capabilities } = await negotiate(client, config.shareRoot, signal)
          if (config.tools.length && !capabilities.tools)
            throw Error('Server does not offer MCP tools')
          if (config.resources && !capabilities.resources)
            throw Error('Server does not offer MCP resources')
          // Roots are a legacy capability. The operator must explicitly share this path.
          if (config.shareRoot && !_meta) rootUri = pathToFileURL(root).href
          const tools = await discover(client, config, _meta, signal)
          signal?.throwIfAborted()
          function expose(name: string) {
            if (name === '@resources' && config.resources) {
              const stop = new AbortController()
              const remove = exposeResources(child.tools, config.name, {
                scope: config.resources,
                timeoutMs: config.timeoutMs,
                request(method, params, signal) {
                  requirePermission()
                  return client.request(
                    method,
                    { _meta, ...params },
                    AbortSignal.any([signal, stop.signal]),
                  )
                },
              })
              return () => {
                stop.abort()
                remove()
              }
            }
            const entry = tools.get(name)
            if (!entry) throw Error(`Missing MCP tool: ${name}`)
            return child.tools.add(entry)
          }
          for (const name of names) {
            if (!hidden.has(name)) visible.set(name, expose(name))
          }
          stale = false
          watch = !!capabilities.tools?.listChanged && !!config.tools.length
          async function refresh() {
            try {
              requirePermission()
              const next = await discover(client, config, _meta)
              if (closed) return
              // Update existing specs in place, preserving tool order and user visibility.
              for (const name of config.tools) {
                const entry = next.get(name)
                if (!entry) {
                  visible.get(name)?.()
                  visible.delete(name)
                  tools.delete(name)
                } else if (tools.has(name)) Object.assign(tools.get(name)!, entry)
                else {
                  if (!hidden.has(name)) visible.set(name, child.tools.add(entry))
                  tools.set(name, entry)
                }
              }
              stale = false
            } catch {
              if (!closed) stale = true
            } finally {
              timer = undefined
            }
          }
          toggle = (name) => {
            if (hidden.has(name)) {
              visible.set(name, expose(name))
              hidden.delete(name)
              return true
            }
            const remove = visible.get(name)
            if (!remove) throw Error('MCP tool unavailable')
            remove()
            visible.delete(name)
            hidden.add(name)
            return false
          }
        },
      })
      let current: Fiber | undefined
      let busy = false
      // Each connection owns the subprocess and tool registrations together.
      // Reusing the parsed configuration also rechecks permissions on every start.
      const change: McpControl['change'] = async (action, signal, credential) => {
        signal?.throwIfAborted()
        ctx.fiber.assertRunning()
        if (busy) throw Error('MCP server change already in progress')
        const needsConnection = action === 'disable' || action === 'reconnect'
        if (needsConnection !== !!current || (action === 'forget' && !identity?.saved))
          throw Error('MCP server state changed')
        busy = true
        try {
          if (action === 'enable' && remote?.auth) {
            if (typeof credential === 'function' && identity) {
              requirePermission()
              token = await identity.login(
                credential,
                signal ? AbortSignal.any([signal, shutdown.signal]) : shutdown.signal,
              )
            } else if (typeof credential === 'string' && validToken(credential)) token = credential
            else throw Error('需要有效的 MCP 访问令牌')
          }
          if (current) {
            await current.dispose()
            current = undefined
          }
          if (action === 'disable' || action === 'forget') return await identity?.forget()
          signal?.throwIfAborted()
          ctx.fiber.assertRunning()
          const next = ctx.use(connection(signal))
          try {
            await next
            signal?.throwIfAborted()
            ctx.fiber.assertRunning()
            if (!next.isReady) throw Error('MCP server not ready')
            current = next
          } catch (error) {
            await next.dispose()
            throw error
          }
        } finally {
          if (!current) token = undefined
          busy = false
        }
      }
      if (!remote?.auth) await change('enable')
      ctx.on('mcp/list', (servers) => {
        servers.push({
          name: config.name,
          tools: [...names],
          enabled: !!current,
          stale: !!current && stale,
          change,
          endpoint: remote?.url,
          auth: remote?.auth && structuredClone(remote.auth),
          exposed: [...visible.keys()],
          toggle(name) {
            if (!current || !toggle || busy) throw Error('MCP server state changed')
            return toggle(name)
          },
        })
      })
    },
  }
}
