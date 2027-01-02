import { realpathSync } from 'node:fs'
import { posix } from 'node:path'
import type { Context } from 'cordis'
import { z } from 'zod'
import { defineTool, toolParameters, type Tool, type ToolContext } from '../../contracts.ts'
import type { Plugin } from '../../core/index.ts'
import { toolArgs } from '../../shared.ts'
import {
  batchChecks,
  confirmExcerpt,
  patchSpecs,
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
import { create, listing, path, probeSource, readRange, search } from './schema.ts'

const probe = z.union([z.array(probeSource).length(2), probeSource]).optional()
const final = z.string().optional()
const pageAnswer = final.describe(
  'Completing standalone HTML? Give the file and change in one sentence. The verifier reports checks.',
)
const checkedCreate = create.extend({ final: pageAnswer })
// A visual review still needs a reply after the patch has been rendered.
function offerPatch(parameters: object, grouped = false) {
  patchSpecs.set(parameters, () => {
    const patch = z.strictObject({ path, edits: edit.shape.edits.unwrap() })
    return {
      name: 'edit',
      description: 'Fix concrete issues with small exact replacements. Use unique old text.',
      parameters: toolParameters(grouped ? z.strictObject({ files: editList(patch) }) : patch),
    }
  })
}
const checkedEdit = edit.safeExtend({
  final: pageAnswer,
  probe: probe.describe(
    'Type edge case on last edit: [actual,expected] (M=this module) or TS importing it via ./',
  ),
})

// Only offer a group for a registered workspace editor. Native calls, file
// approvals, version checks and the batch verifier all stay on the usual path.
type Draft = Map<string, z.output<typeof edit>>
const editors = new WeakMap<
  object,
  {
    checked: boolean
    preview(
      files: z.output<typeof edit>[],
      signal: AbortSignal,
      draft: Draft,
    ): Promise<true | string | undefined>
  }
>()
export function batchEdits(): Plugin {
  // A whole file has one explicit field. Never infer it from missing hunk text.
  const advertised = editList(
    z.strictObject({ path, content: z.string().optional(), edits: edit.shape.edits }),
  )
  function normalize(value: unknown) {
    const item = create.safeParse(value)
    return item.success ? { path: item.data.path, whole: true, new: item.data.content } : value
  }
  const batch = z.strictObject({ files: editList(z.preprocess(normalize, edit)) })
  const reuse = z
    .array(path)
    .min(1)
    .max(31)
    .optional()
    .describe('Only after a failed preview: paths to resubmit unchanged with the corrected files.')
  const checkedBatch = batch.extend({ probe, final, reuse })
  const legacyBatch = z.strictObject({ files: editList(z.preprocess(normalize, checkedEdit)) })
  const spec = z.strictObject({ files: advertised })
  const checkedSpec = spec.extend({
    reuse,
    probe: probeSource
      .optional()
      .describe('Optional TS source string importing via ./ to check precise caller return types.'),
    final: final.describe('For a checked delivery, summarize the change.'),
  })
  return {
    name: 'batch-edits',
    inject: ['tools'],
    apply(ctx) {
      const drafts = new WeakMap<AbortSignal, Draft>()
      // Draft text expires on the next call. Unwritten targets survive reads and
      // only a confirmed workspace edit, a new instruction or task end retires them.
      const pending = new WeakMap<AbortSignal, Set<string>>()
      const key = (path: string) => {
        const name = posix.normalize(path.replaceAll('\\', '/'))
        return process.platform === 'win32' ? name.toLowerCase() : name
      }
      const clear = (signal: AbortSignal) => {
        drafts.delete(signal)
        pending.delete(signal)
      }
      ctx.on('agent/steer', clear)
      ctx.on('agent/finish', clear)
      ctx.on('agent/block', (signal) => {
        const missing = pending.get(signal)
        return missing?.size ? 'Unwritten edits: ' + JSON.stringify([...missing]) : undefined
      })
      ctx.on('agent/batch', (signal, _, calls, results) => {
        if (calls.length !== 1) drafts.delete(signal)
        const missing = pending.get(signal)
        if (!missing?.size) return
        for (const [i, call] of calls.entries()) {
          const result = results[i]
          if (call.name !== 'edit' || !result?.ok || result.access !== 'write') continue
          const path = toolArgs(call)?.path
          if (typeof path === 'string') missing.delete(key(path))
        }
      })
      ctx.on('agent/toolset', (tools) => {
        const editor = tools.find((t) => t.name === 'edit')
        const workspace = editor && editors.get(editor.parameters)
        if (!editor || !workspace) return
        const { checked } = workspace
        const input = checked ? checkedBatch : batch
        const group = {
          name: editor.name,
          description:
            'Submit all related changes together, including callers. For each short fully visible file use {path,content} with the complete replacement. Otherwise use {path,edits:[{old,new}]}. Each saves independently.',
          parameters: toolParameters(checked ? checkedSpec : spec),
        }
        offerPatch(group.parameters, true)
        return {
          tools: tools.map((t) => {
            if (t === editor) return group
            if (!checked || t.name !== 'search' || !workspaceArgumentSpecs.has(t.parameters))
              return t
            // Make the choice explicit without changing the default for old calls.
            const parameters = toolParameters(search.extend({ read: z.boolean() }))
            workspaceArgumentSpecs.add(parameters)
            return { ...t, parameters }
          }),
          async expand(call, preview) {
            const signal = preview?.signal
            const prior = signal && drafts.get(signal)
            if (signal) drafts.delete(signal)
            if (call.name !== editor.name) return [call]
            const args = toolArgs(call)
            if (!args || !('files' in args)) return [call]
            // Old calls may check individual files. Never mix the two forms.
            const parser =
              checked && !('probe' in args || 'final' in args || 'reuse' in args)
                ? legacyBatch
                : input
            const result = parser.safeParse(args)
            const reject = (reason: string) => {
              const invalid = { ...call }
              inputErrors.set(invalid, reason)
              return [invalid]
            }
            if (!result.success) return reject(z.prettifyError(result.error))
            const { files, reuse: paths }: { files: z.output<typeof edit>[]; reuse?: string[] } =
              result.data
            if (paths) {
              if (!prior || files.length + paths.length > 32)
                return reject('Resubmit a complete batch of at most 32 files.')
              for (const path of paths) {
                const item = prior.get(path)
                if (!item) return reject('Unknown retry path: ' + path)
                files.push(item)
              }
            }
            const members = new Set(files.map((f) => key(f.path)))
            if (members.size !== files.length) return reject('Use one edit per file.')
            if (paths && prior && signal) {
              for (const path of prior.keys()) {
                if (members.has(key(path))) continue
                drafts.set(signal, prior)
                return reject('Nothing written. Include missing path in files or reuse: ' + path)
              }
            }
            if (signal && checked && (files.length > 1 || pending.get(signal)?.size)) {
              const draft: Draft = new Map()
              const verdict = await ctx.tools.enqueue(signal, () =>
                workspace.preview(files, signal, draft),
              )
              if (paths && !verdict)
                return reject('Batch changed or no longer visible. Read and resubmit.')
              const failure = typeof verdict === 'string' && verdict
              if (verdict && draft.size === files.length) {
                // A fully checked replacement may leave a former target untouched.
                const missing = pending.get(signal)
                if (!missing || [...members].some((path) => missing.has(path))) {
                  if (failure || missing?.size) pending.set(signal, members)
                } else if (failure) for (const path of members) missing.add(path)
              }
              if (failure) {
                if (preview?.canRepair && draft.size === files.length) {
                  drafts.set(signal, draft)
                  return reject(
                    failure +
                      '\nSend corrections in files. List every other path in reuse. Original batch: ' +
                      JSON.stringify([...draft.keys()]),
                  )
                }
                return reject(failure)
              }
            }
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
            if (!paths && files.some((file) => file.whole)) bindGroup(call, calls)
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
  async function loadEdit(args: z.output<typeof edit>, signal: AbortSignal) {
    const file = await resolvePath(base, args.path, signal)
    const before = await snapshot(file, signal)
    const evidence = versions?.observe(signal, file, before)
    return { before, evidence } as const
  }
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
        'Find callers: read:true includes editable short files. Use an array for alternatives (literal strings, no regex).',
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
        const { before, evidence } = await loadEdit(args, signal)
        const { text, ranges } = plan(before, args, evidence)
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
  if (editor) {
    offerPatch(editor.parameters)
    editors.set(editor.parameters, {
      checked: !!checkCode,
      async preview(files, signal, draft) {
        if (
          !ctx ||
          !versions ||
          !ctx.tools.has('read') ||
          ctx.get('workspaceEdits')?.root !== base ||
          !files.every((f) => /\.(?:[cm]?ts|tsx)$/i.test(f.path))
        )
          return
        const proposed = new Map<string, string>()
        for (const args of files) {
          const revision = await loadEdit(args, signal).catch(() => signal.throwIfAborted())
          if (!revision || revision.evidence !== 'current' || proposed.has(args.path)) return
          try {
            const { text } = plan(revision.before, args, revision.evidence)
            if (text === revision.before.content) return
            proposed.set(args.path, text)
            draft.set(args.path, {
              path: args.path,
              whole: true,
              new: text,
              version: 'read',
            })
          } catch (error) {
            return `No edits applied. Fix ${args.path} and resubmit the batch. ${String(error)}`
          }
        }
        return ctx.serial('code/preview-edits', proposed, signal)
      },
    })
  }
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
