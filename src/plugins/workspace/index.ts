import { realpathSync } from 'node:fs'
import type { Context } from 'cordis'
import { z } from 'zod'
import { defineTool, toolParameters, type Tool, type ToolContext } from '../../contracts.ts'
import type { Plugin } from '../../core/index.ts'
import { toolArgs } from '../../shared.ts'
import {
  batchChecks,
  confirmExcerpt,
  submittedReplies,
  workspaceArgumentSpecs,
} from '../context-reads.ts'
import { confirmResult, inputErrors } from '../tools.ts'
import type { FileApproval } from './approval.ts'
import { edit, editList, plan } from './edit.ts'
import { bindGroup, visibleVersions } from './versions.ts'
import { focusFiles } from './focus.ts'
import {
  commit,
  identity,
  type Journal,
  resolvePath,
  snapshot,
  type Snapshot,
  workspaceEdits,
} from './files.ts'
import { readPage, scan } from './scan.ts'
import { listing, path, probeSource, readRange, search } from './schema.ts'

const probe = z.union([z.array(probeSource).length(2), probeSource]).optional()
const final = z.string().optional()
const create = z.strictObject({ path, content: z.string() })
const pageAnswer = final.describe(
  'Completing standalone HTML? Give the file and change in one sentence. The verifier reports checks.',
)
const checkedCreate = create.extend({ final: pageAnswer })
const checkedEdit = edit.safeExtend({
  final: pageAnswer,
  probe: probe.describe(
    'Type edge case on last edit: [actual,expected] (M=this module) or TS importing it via ./',
  ),
})

// Only offer a group for a registered workspace editor. Native calls, file
// approvals, version checks and the batch verifier all stay on the usual path.
const editors = new WeakMap<object, typeof edit | typeof checkedEdit>()
export function batchEdits(): Plugin {
  // Refinements are invisible in JSON Schema. Advertise the two complete forms
  // while the parser still accepts older exact replacements and per-file checks.
  const { version, edits, new: text } = edit.shape
  const advertised = editList(
    z.union([
      z.strictObject({ path, whole: z.literal(true), new: text.unwrap(), version }),
      z.strictObject({ path, edits: edits.unwrap(), version }),
    ]),
  )
  const batch = z.strictObject({ files: editList(edit) })
  const checkedBatch = batch.extend({
    probe: probe.describe(
      'TS consumer via ./ covering all edits. Assert exact returns of changed callers and an API boundary. Or [actual,expected] (M=last file).',
    ),
    final: final.describe(
      'Completed probe: give the outcome and checks. Standalone HTML: file and change only.',
    ),
  })
  const legacyBatch = z.strictObject({ files: editList(checkedEdit) })
  return {
    name: 'batch-edits',
    apply(ctx) {
      ctx.on('agent/toolset', (tools) => {
        const editor = tools.find((t) => t.name === 'edit')
        const schema = editor && editors.get(editor.parameters)
        if (!editor || !schema) return
        const checked = schema === checkedEdit
        const input = checked ? checkedBatch : batch
        const spec = {
          name: editor.name,
          description:
            'Submit related files together. Each saves independently. Use whole:true only for complete visible files. Match unique, non-overlapping original text.',
          parameters: toolParameters(input.extend({ files: advertised })),
        }
        return {
          tools: tools.map((t) => (t === editor ? spec : t)),
          expand(call) {
            if (call.name !== editor.name) return [call]
            const args = toolArgs(call)
            if (!args || !('files' in args)) return [call]
            // Old calls may check individual files. Never mix the two forms.
            const parser = checked && !('probe' in args || 'final' in args) ? legacyBatch : input
            const result = parser.safeParse(args)
            if (!result.success) {
              const invalid = { ...call }
              inputErrors.set(invalid, z.prettifyError(result.error))
              return [invalid]
            }
            const { files } = result.data
            const check = 'probe' in result.data && result.data.probe
            const extra = check
              ? { probe: check }
              : files.length === 1 && args.final
                ? { final: args.final }
                : undefined
            const calls = files.map((file, i) => ({
              name: editor.name,
              id: i ? call.id + '_' + i : call.id,
              arguments: JSON.stringify(
                extra && i === files.length - 1 ? { ...file, ...extra } : file,
              ),
            }))
            if (files.some((file) => file.whole)) bindGroup(call, calls)
            if (check)
              batchChecks.set(calls.at(-1)!, {
                multiple: files.length > 1,
                answer: typeof args.final === 'string' ? args.final.trim() : undefined,
              })
            return calls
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
  focus?: boolean | 'shared',
  checkCode?: boolean,
): Tool[] {
  const base = realpathSync.native(root)
  const versions = ctx && visibleVersions(ctx, base)
  function published(
    context: ToolContext,
    args: { path: string; final?: string },
    revision: Awaited<ReturnType<typeof commit>>,
    source: string,
    submitted: string | undefined,
    previous?: Snapshot,
  ) {
    const output =
      (previous ? 'Edited ' : 'Created ') + args.path + ' · version ' + revision.version
    // Version evidence must match the original call, before BOM and EOL normalization.
    if (submitted === undefined) versions?.invalidate(context.signal, revision.file)
    else versions?.remember(context.signal, revision.file, revision, output, submitted)
    const answer = args.final?.trim()
    if (!answer || !/\.html?$/i.test(args.path)) return output
    const key = (v: Pick<Snapshot, 'stat' | 'version'>) =>
      revision.file + '\0' + identity(v.stat) + ':' + v.version
    return confirmResult(
      context,
      output,
      (result) => {
        submittedReplies.set(result, {
          before: output,
          source,
          answer,
          previous: previous && key(previous),
          revision: key(revision),
        })
      },
      'write',
    )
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
      description:
        'Find callers with read:true to include complete short files for editing. Literal query or array (any match, one hit per line).',
      access: 'read',
      schema: search.extend({ read: z.boolean().optional() }),
      async run(args, context) {
        const { signal } = context
        if (!args.read || !versions || !ctx?.tools.has('read')) return scan(base, signal, args)
        const matches = new Map<string, string>()
        const hits = await scan(base, signal, args, undefined, matches)
        if (!matches.size || matches.size > 8) return hits
        const paths = [...matches.keys()].sort()
        const reads = await ctx.tools.reads(context).batch(
          paths.map((path) => ({ name: 'read', args: JSON.stringify({ path, limit: 80 }) })),
          signal,
        )
        return versions.sources(context, reads, paths, matches) ?? hits
      },
    }),
    defineTool({
      name: 'read',
      description:
        '1-based UTF-8 lines and version. Request independent files together. Reuse visible text for edits.',
      access: 'read',
      schema: readRange,
      async run({ path, start, limit }, context) {
        const { signal } = context
        const file = await resolvePath(base, path, signal)
        const before = await snapshot(file, signal)
        const { output, complete } = readPage(
          context,
          'version ' + before.version,
          before.content,
          start,
          limit,
          (result) => confirmExcerpt(result, file, before.version, start),
        )
        if (complete) versions?.remember(signal, file, before, output)
        else versions?.observe(signal, file, before)
        return output
      },
    }),
    defineTool({
      name: 'edit',
      description:
        'Use one edits:[{old,new}] per file. Match unique, non-overlapping original text. Merge nearby changes. For short complete files use whole:true and new.',
      access: 'write',
      schema: checkCode ? checkedEdit : edit,
      async run(args, context) {
        const { signal } = context
        const { path } = args
        const file = await resolvePath(base, path, signal)
        const before = await snapshot(file, signal)
        const { text, ranges } = plan(before, args, versions?.observe(signal, file, before))
        if (before.content === text) throw new Error('Edit would leave the file unchanged')
        const revision = await commit(base, path, text, signal, before, journal, approve, ranges)
        const complete = args.whole || (args.old === before.content && args.new === text)
        return published(context, args, revision, text, complete ? args.new : undefined, before)
      },
    }),
    defineTool({
      name: 'write',
      description: 'Create a complete new file in one call. Use edit for existing files.',
      access: 'write',
      schema: checkCode ? checkedCreate : create,
      async run(args, context) {
        const { path, content } = args
        const { signal } = context
        const revision = await commit(base, path, content, signal, undefined, journal, approve)
        return published(context, args, revision, content, content)
      },
    }),
  ]
  for (const tool of tools) workspaceArgumentSpecs.add(tool.parameters)
  const editor = tools.find((tool) => tool.name === 'edit')
  if (editor) editors.set(editor.parameters, checkCode ? checkedEdit : edit)
  if (ctx && versions) {
    if (focus) focusFiles(ctx, base, versions, focus === 'shared')
    // An explicit host setting wins. Otherwise bind preloading to the requesting plugin's lifetime.
    ctx.provide('workspaceFocus', (owner: Context) => {
      if (focus === undefined) focusFiles(owner, base, versions)
    })
  }
  if (editor && ctx?.get('policy')?.allows(editor))
    ctx.provide('workspaceEdits', workspaceEdits(base, journal, approve))
  return tools
}
