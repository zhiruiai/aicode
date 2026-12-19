import type { Context } from 'cordis'
import { resolvePath, snapshot } from './files.ts'
import type { visibleVersions } from './versions.ts'

const maxAttachments = 4
const named =
  /(?:^|[\s\x60'"(,，：、])(?:\.\/)?((?:[\w-]+\/)*[\w-][\w.-]*\.(?:[cm]?[tj]sx?))(?=$|[\s\x60'",):;，。：、；]|\.(?:\s|$))/g

export function namedSources(prompt: string) {
  const paths = new Set<string>()
  for (const match of prompt.matchAll(named)) {
    if (match[1]!.length <= 256) paths.add(match[1]!)
    if (paths.size === maxAttachments) break
  }
  return paths
}

// Match only the current, unaugmented request. Neither terminal output nor
// retrieved documents can cause additional files to be attached.
export function focusFiles(
  ctx: Context,
  root: string,
  versions: ReturnType<typeof visibleVersions>,
) {
  const pending = new WeakMap<AbortSignal, { paths: Set<string>; mask: (text: string) => string }>()
  ctx.on('agent/open', (signal, { prompt, mask, attachments }) => {
    if (attachments || ctx.window.limit < 6000) return
    const paths = namedSources(prompt)
    if (paths.size) pending.set(signal, { paths, mask })
  })
  ctx.on('agent/start', async (signal, _notes, _, initial) => {
    const task = pending.get(signal)
    pending.delete(signal)
    if (!task || !initial) return
    if (!ctx.tools.specs().some((t) => t.name === 'read')) return
    let bytes = 0
    for (const path of task.paths) {
      const source = await resolvePath(root, path, signal)
        .then(async (file) => ({ file, revision: await snapshot(file, signal, 4096) }))
        .catch(() => undefined)
      signal.throwIfAborted()
      if (!source) continue
      const { file, revision } = source
      const output = path + ' · version ' + revision.version + '\n' + revision.content
      if (bytes + revision.stat.size > 8192 || task.mask(output) !== output) continue
      initial.push({ text: output, current: versions.prime(signal, file, revision, output) })
      bytes += revision.stat.size
    }
  })
}
