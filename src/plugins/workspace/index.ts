import { realpathSync } from 'node:fs'
import type { Context } from 'cordis'
import { z } from 'zod'
import { defineTool, toolParameters, type Tool } from '../../contracts.ts'
import type { Plugin } from '../../core/index.ts'
import { toolArgs } from '../../shared.ts'
import type { FileApproval } from './approval.ts'
import { edit, plan } from './edit.ts'
import { visibleVersions } from './versions.ts'
import { focusFiles } from './focus.ts'
import { commit, type Journal, resolvePath, snapshot, workspaceEdits } from './files.ts'
import { numberedLines, scan } from './scan.ts'
import { listing, path, probeSource, readRange, search } from './schema.ts'

const checkedEdit = edit.safeExtend({
  probe: z
    .union([z.array(probeSource).length(2), probeSource])
    .optional()
    .describe(
      'For types, include edge cases with the last edit. [actual,expected] (M=this module) or TS importing this file via ./ for valid and invalid calls.',
    ),
})

// Only offer a group for a registered workspace editor. Native calls, file
// approvals, version checks and the batch verifier all stay on the usual path.
const editors = new WeakMap<object, typeof edit | typeof checkedEdit>()
export function batchEdits(): Plugin {
  return {
    name: 'batch-edits',
    apply(ctx) {
      ctx.on('agent/toolset', (tools) => {
        const editor = tools.find((t) => t.name === 'edit')
        const schema = editor && editors.get(editor.parameters)
        if (!editor || !schema) return
        const batch = z.strictObject({ files: z.array(schema).min(1).max(32) })
        const spec = {
          name: editor.name,
          description:
            'Include all related files in one call. Files save independently, in order. ' +
            editor.description,
          parameters: toolParameters(batch),
        }
        return {
          tools: tools.map((t) => (t === editor ? spec : t)),
          expand(call) {
            if (call.name !== editor.name) return [call]
            const result = batch.safeParse(toolArgs(call))
            if (!result.success) return [call]
            return result.data.files.map((file, i) => ({
              name: editor.name,
              id: i ? call.id + '_' + i : call.id,
              arguments: JSON.stringify(file),
            }))
          },
        }
      })
    },
  }
}

export type { FileApproval, FileChange } from './approval.ts'

declare module 'cordis' {
  interface Context {
    workspaceEdits: ReturnType<typeof workspaceEdits>
    workspaceFocus(owner: Context): void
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
  focus?: boolean,
  checkCode?: boolean,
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
      schema: listing,
      run: (args, { signal, id }) =>
        scan(base, signal, args, (count, truncated) => {
          if (id) ctx?.emit('workspace/list', id, count, truncated)
        }),
    }),
    defineTool({
      name: 'search',
      description: checkCode
        ? 'Literal search. TS callers: code readImpact(path).'
        : 'Literal line search. Limit counts matches.',
      access: 'read',
      schema: search,
      run: (args, { signal }) => scan(base, signal, args),
    }),
    defineTool({
      name: 'read',
      description: '1-based UTF-8 lines and version. Batch known paths once.',
      access: 'read',
      schema: readRange,
      async run({ path, start, limit }, { signal }) {
        const file = await resolvePath(base, path, signal)
        const before = await snapshot(file, signal)
        const { rows, count } = numberedLines(before.content, limit, start)
        const output = `version ${before.version} (${count} lines)\n${rows.join('\n')}`
        if (start === 1 && rows.length === count && output.length <= 24000)
          versions?.remember(signal, file, before, output)
        else versions?.observe(signal, file, before)
        return output
      },
    }),
    defineTool({
      name: 'edit',
      description:
        'Shortest unique {old,new} or disjoint edits. Whole file needs full read, attachment or version.',
      access: 'write',
      schema: checkCode ? checkedEdit : edit,
      async run(args, { signal }) {
        const { path } = args
        const file = await resolvePath(base, path, signal)
        const before = await snapshot(file, signal)
        const { text, ranges } = plan(before, args, versions?.observe(signal, file, before))
        if (before.content === text) throw new Error('Edit would leave the file unchanged')
        const revision = await commit(base, path, text, signal, before, journal, approve, ranges)
        const complete = args.whole || (args.old === before.content && args.new === text)
        return published(signal, 'Edited ' + path, revision, complete ? args.new : undefined)
      },
    }),
    defineTool({
      name: 'write',
      description: 'Create only. Use edit for existing files.',
      access: 'write',
      schema: z.strictObject({ path, content: z.string() }),
      async run({ path, content }, { signal }) {
        const revision = await commit(base, path, content, signal, undefined, journal, approve)
        return published(signal, 'Created ' + path, revision, content)
      },
    }),
  ]
  const editor = tools.find((tool) => tool.name === 'edit')
  if (editor) editors.set(editor.parameters, checkCode ? checkedEdit : edit)
  if (ctx && versions) {
    if (focus) focusFiles(ctx, base, versions)
    // An explicit host setting wins. Otherwise bind preloading to the requesting plugin's lifetime.
    ctx.provide('workspaceFocus', (owner: Context) => {
      if (focus === undefined) focusFiles(owner, base, versions)
    })
  }
  if (editor && ctx?.get('policy')?.allows(editor))
    ctx.provide('workspaceEdits', workspaceEdits(base, journal, approve))
  return tools
}
