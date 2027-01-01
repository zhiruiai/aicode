import type { Context } from 'cordis'
import { identity, resolvePath, snapshot } from './files.ts'
import type { visibleVersions } from './versions.ts'

declare module 'cordis' {
  interface Events {
    'workspace/preflight'(
      path: string,
      signal: AbortSignal,
    ):
      ((root: string, version: string, identity: string) => Promise<string | undefined>) | undefined
  }
}

const maxAttachments = 4
const maxBytes = 8192
const named =
  /(?:^|[\s\x60'"(,，：、])(?:\.\/)?((?:[\w-]+\/)*[\w-][\w.-]*\.(?:[cm]?[tj]sx?|(html|s?css|vue|svelte)))(?=$|[\s\x60'",):;，。：、；？！]|[.?!](?:\s|$))/g

export function namedSources(prompt: string, includeWeb = false, limit = maxAttachments) {
  const paths = new Set<string>()
  const text = prompt.replaceAll('\\', '/').replace(/[“”‘’「」『』【】（）]/g, ' ')
  for (const match of text.matchAll(named)) {
    if (!includeWeb && match[2]) continue
    if (match[1]!.length <= 256) paths.add(match[1]!)
    if (paths.size === limit) break
  }
  return paths
}

// Match only the current, unaugmented request. Neither terminal output nor
// retrieved documents can cause additional files to be attached.
export function focusFiles(
  ctx: Context,
  root: string,
  versions: ReturnType<typeof visibleVersions>,
  shared = false,
) {
  const pending = new WeakMap<AbortSignal, { paths: Set<string>; mask: (text: string) => string }>()
  ctx.on('agent/open', (signal, { prompt, mask, attachments }) => {
    if (attachments || ctx.window.limit < 6000) return
    // Look one name ahead to detect a partial set without reading extra files.
    const paths = namedSources(prompt, true, maxAttachments + 1)
    if (paths.size) pending.set(signal, { paths, mask })
  })
  ctx.on('agent/start', async (signal, _notes, _, initial) => {
    const task = pending.get(signal)
    pending.delete(signal)
    if (!task || !initial) return
    if (!ctx.tools.has('read')) return
    let bytes = 0
    const sources = await Promise.all(
      [...task.paths].slice(0, maxAttachments).map(async (path) => {
        try {
          const file = await resolvePath(root, path, signal)
          const inspect = task.paths.size === 1 && ctx.bail('workspace/preflight', path, signal)
          const revision = await snapshot(file, signal, inspect ? 16384 : shared ? maxBytes : 4096)
          return { path, file, revision, inspect }
        } catch {
          signal.throwIfAborted()
          return undefined
        }
      }),
    )
    for (const source of sources) {
      if (!source) continue
      const { path, file, revision, inspect } = source
      const output = path + ' · version ' + revision.version + '\n' + revision.content
      if ((!inspect && bytes + revision.stat.size > maxBytes) || task.mask(output) !== output)
        continue
      if (inspect) {
        const note = await inspect(root, revision.version, identity(revision.stat))
        // An invalidated snapshot must not become implicit edit evidence.
        if (note === undefined) continue
        if (note) initial.push({ transient: true, text: '\n' + note })
      }
      initial.push({
        text: output,
        requestedFiles: task.paths.size,
        current: versions.prime(signal, file, revision, output),
      })
      bytes += revision.stat.size
    }
  })
}
