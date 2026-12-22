import { realpathSync } from 'node:fs'
import type { Context } from 'cordis'
import { z } from 'zod'
import { defineTool, type Tool } from '../../contracts.ts'
import type { FileApproval } from './approval.ts'
import { edit, plan } from './edit.ts'
import { visibleVersions } from './versions.ts'
import { focusFiles } from './focus.ts'
import { commit, type Journal, resolvePath, snapshot, workspaceEdits } from './files.ts'
import { numberedLines, scan } from './scan.ts'
import { limit, path, readRange } from './schema.ts'

export type { FileApproval, FileChange } from './approval.ts'

declare module 'cordis' {
  interface Context {
    workspaceEdits: ReturnType<typeof workspaceEdits>
  }
  interface Events {
    'workspace/list'(id: string, count: number, truncated: boolean): void
  }
}

export function workspaceTools(
  root: string,
  journal?: Journal,
  approve?: FileApproval,
  ctx?: Context,
  focus = false,
): Tool[] {
  const base = realpathSync.native(root)
  const versions = ctx && visibleVersions(ctx, base)
  function published(
    signal: AbortSignal,
    label: string,
    revision: Awaited<ReturnType<typeof commit>>,
    submitted?: string,
  ) {
    const output = label + ' · version ' + revision.version
    if (submitted === undefined) versions?.invalidate(signal, revision.file)
    else versions?.remember(signal, revision.file, revision, output, submitted)
    return output
  }
  const tools: Tool[] = [
    defineTool({
      name: 'list',
      description: 'List files recursively.',
      access: 'read',
      schema: z.strictObject({ path: path.optional(), limit }),
      run: (args, { signal, id }) =>
        scan(base, signal, args, (count, truncated) => {
          if (id) ctx?.emit('workspace/list', id, count, truncated)
        }),
    }),
    defineTool({
      name: 'search',
      description: 'Case-sensitive literal line search.',
      access: 'read',
      schema: z.strictObject({ path: path.optional(), query: z.string().min(1).max(512), limit }),
      run: (args, { signal }) => scan(base, signal, args),
    }),
    defineTool({
      name: 'read',
      description: 'Numbered UTF-8 lines (1-based) and version.',
      access: 'read',
      schema: readRange,
      async run({ path, start, limit }, { signal }) {
        const file = await resolvePath(base, path, signal)
        const before = await snapshot(file, signal)
        const { rows, count } = numberedLines(before.content, limit, start)
        const output = `version ${before.version} (${count} lines)\n${rows.join('\n')}`
        if (start === 1 && rows.length === count && output.length <= 24000)
          versions?.remember(signal, file, before, output)
        return output
      },
    }),
    defineTool({
      name: 'write',
      description:
        'Create UTF-8 file and parents. No overwrite. For large files, start small and extend with edit.',
      access: 'write',
      schema: z.strictObject({ path, content: z.string() }),
      async run({ path, content }, { signal }) {
        const revision = await commit(base, path, content, signal, undefined, journal, approve)
        return published(signal, 'Created ' + path, revision, content)
      },
    }),
    defineTool({
      name: 'edit',
      description:
        'Unique exact old/new or atomic disjoint edits. whole:true + new needs a full read or version hash. Attached files count as read.',
      access: 'write',
      schema: edit.extend({ path }),
      async run({ path, ...args }, { signal }) {
        const file = await resolvePath(base, path, signal)
        const before = await snapshot(file, signal)
        const { text, ranges } = plan(before, args, versions?.get(signal, file))
        if (before.content === text) throw new Error('Edit would leave the file unchanged')
        const revision = await commit(base, path, text, signal, before, journal, approve, ranges)
        return published(signal, 'Edited ' + path, revision, args.whole ? args.new : undefined)
      },
    }),
  ]
  const editor = tools.find((tool) => tool.name === 'edit')
  if (focus && ctx && versions) focusFiles(ctx, base, versions)
  if (editor && ctx?.get('policy')?.allows(editor))
    ctx.provide('workspaceEdits', workspaceEdits(base, journal, approve))
  return tools
}
