import { realpathSync } from 'node:fs'
import { relative, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { z } from 'zod'
import { defineTool } from '../../contracts.ts'
import type { Plugin } from '../../core/index.ts'
import { clip } from '../../shared.ts'
import { commandTool } from '../command.ts'
import { stdioConfig } from '../stdio.ts'
import { resolvePath, snapshot } from '../workspace/files.ts'
import { stdio } from './stdio.ts'

export const lspConfig = stdioConfig.extend({ languageId: z.string().trim().min(1).max(80) })
const options = lspConfig.extend({ root: z.string().min(1) })
export type LspOptions = z.infer<typeof options>

const initialized = z.object({
  capabilities: z.object({ positionEncoding: z.literal('utf-16').optional() }),
})
const markup = z.union([z.string(), z.object({ value: z.string() })])
const hover = z.object({ contents: z.union([markup, z.array(markup)]) })
const range = z.object({
  start: z.object({ line: z.int().nonnegative(), character: z.int().nonnegative() }),
})
const location = z.union([
  z.object({ uri: z.string(), range }),
  z
    .object({ targetUri: z.string(), targetSelectionRange: range })
    .transform((link) => ({ uri: link.targetUri, range: link.targetSelectionRange })),
])

async function locations(root: string, reply: unknown, signal: AbortSignal) {
  const items = Array.isArray(reply) ? reply : [reply]
  const paths = new Map<string, string>()
  const rows: string[] = []
  for (const item of items.slice(0, 80)) {
    const {
      uri,
      range: { start },
    } = location.parse(item)
    if (!paths.has(uri)) {
      const url = new URL(uri)
      if (url.protocol !== 'file:' || url.hostname) continue
      const path = relative(root, fileURLToPath(url))
      try {
        await resolvePath(root, path, signal)
        paths.set(uri, path.split(sep).join('/'))
      } catch {
        signal.throwIfAborted()
        paths.set(uri, '')
      }
    }
    const path = paths.get(uri)
    if (path) rows.push(`${path}:${start.line + 1}:${start.character + 1}`)
  }
  if (items.length > 80) rows.push('[truncated]')
  return clip(rows.join('\n'), 8192) || '(none)'
}

function queryTool(client: ReturnType<typeof stdio>, root: string, languageId: string) {
  const opened = new Map<string, { hash: string; readers: number }>()
  let version = 0
  return defineTool({
    name: 'lsp',
    access: 'read',
    description: 'Inspect a workspace symbol. Use 1-based line and UTF-16 column.',
    schema: z.strictObject({
      op: z.enum(['hover', 'definition', 'references']),
      path: z.string().min(1).max(2048),
      line: z.int().positive(),
      column: z.int().positive(),
    }),
    async run({ op, path, line, column }, { signal }) {
      const file = await resolvePath(root, path, signal)
      const { content, hash } = await snapshot(file, signal)
      signal.throwIfAborted()
      const uri = pathToFileURL(file).href
      const textDocument = { uri }
      // Concurrent readers share one open, then close it so later edits are visible.
      const active = opened.get(uri) ?? { hash, readers: 0 }
      if (active.hash !== hash) throw new Error('Document changed during query. Retry.')
      if (!active.readers) {
        client.send({
          method: 'textDocument/didOpen',
          params: { textDocument: { uri, languageId, version: ++version, text: content } },
        })
        opened.set(uri, active)
      }
      active.readers++
      try {
        const result = await client.request(
          'textDocument/' + op,
          {
            textDocument,
            position: { line: line - 1, character: column - 1 },
            context: op === 'references' ? { includeDeclaration: true } : undefined,
          },
          signal,
        )
        if (result === null) return '(none)'
        if (op !== 'hover') return locations(root, result, signal)
        const { contents } = hover.parse(result)
        const items = Array.isArray(contents) ? contents : [contents]
        return clip(
          items.map((item) => (typeof item === 'string' ? item : item.value)).join('\n'),
          8192,
        )
      } finally {
        active.readers--
        if (active.readers === 0) {
          opened.delete(uri)
          client.send({ method: 'textDocument/didClose', params: { textDocument } })
        }
      }
    },
  })
}

export function languageServer(input: LspOptions): Plugin {
  const config = options.parse(input)
  return {
    name: 'lsp',
    inject: ['policy', 'tools'],
    async apply(ctx) {
      if (!ctx.policy.allows(commandTool(config.root)))
        throw new Error('LSP server requires exec permission')
      const root = realpathSync.native(config.root)
      const client = stdio({ ...config, root })
      let ready = false
      ctx.effect(() => async () => {
        try {
          if (ready) {
            await client.request('shutdown', undefined, undefined, 500)
            client.send({ method: 'exit' })
          }
        } catch {
          // A failed or unresponsive peer is still closed by the transport.
        } finally {
          await client.close()
        }
      })
      initialized.parse(
        await client.request('initialize', {
          processId: process.pid,
          rootUri: pathToFileURL(root).href,
          capabilities: {
            general: { positionEncodings: ['utf-16'] },
            textDocument: {
              definition: { linkSupport: true },
              hover: { contentFormat: ['plaintext', 'markdown'] },
            },
          },
        }),
      )
      client.send({ method: 'initialized', params: {} })
      ready = true
      ctx.effect(() => ctx.tools.add(queryTool(client, root, config.languageId)))
    },
  }
}
