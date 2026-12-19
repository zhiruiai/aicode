import { createHash } from 'node:crypto'
import type { Context } from 'cordis'
import { z } from 'zod'
import { defineTool } from '../../contracts.ts'
import { errorText } from '../../shared.ts'
import type { Replacement } from '../workspace/approval.ts'
import { combine } from '../workspace/edit.ts'
import { SnapshotCommitError } from '../workspace/files.ts'
import { display, newDiagnostics, positionOf, type Project } from './project.ts'

type Request = { line?: number; column?: number; query?: string; version?: string }
type Span = Replacement & { prefix: number }
type Edit = { key: string; path: string; original: string; content: string; ranges: Span[] }
const preferences = { allowRenameOfImportPath: false, providePrefixAndSuffixTextForRename: true }
const stale = () => Error('Stale rename version. Preview again.')

function identifier(p: Project, name: string) {
  if (
    name.length > 128 ||
    !/^[$_\p{ID_Start}][$_\p{ID_Continue}]*$/u.test(name) ||
    /\p{Default_Ignorable_Code_Point}/u.test(name)
  )
    return false
  const { ts } = p
  const token = ts
    .createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.Standard, name)
    .scan()
  return (
    token === ts.SyntaxKind.Identifier ||
    (token > ts.SyntaxKind.LastFutureReservedWord &&
      token !== ts.SyntaxKind.AwaitKeyword &&
      token <= ts.SyntaxKind.LastKeyword)
  )
}

function fingerprint(p: Project, file: string, offset: number, name: string) {
  const versions = Array.from(p.files, ([path, item]) => [path, item.version]).sort()
  return createHash('sha256')
    .update(JSON.stringify([file, offset, name, versions]))
    .digest('hex')
    .slice(0, 16)
}

// A rename can silently capture a local binding without any compiler error.
// Resolve the transformed symbol in an isolated overlay and require exactly
// the same set of references, accounting for shorthand and import aliases.
function checkPlan(p: Project, edits: Edit[], file: string, position: number, signal: AbortSignal) {
  const { ts, host } = p
  const locations = new Set<string>()
  const files = new Map<string, string>()
  let anchor = -1
  for (const { key, ranges, content } of edits) {
    files.set(key, content)
    let delta = 0
    for (const range of ranges) {
      const next = range.start + delta + range.prefix
      if (key === file && range.start === position) anchor = next
      locations.add(key + ':' + next)
      delta += range.text.length - (range.end - range.start)
    }
  }
  const service = ts.createLanguageService({
    ...host,
    getScriptSnapshot: (path) =>
      files.has(path)
        ? ts.ScriptSnapshot.fromString(files.get(path)!)
        : host.getScriptSnapshot(path),
    readFile: (path) => files.get(path) ?? host.readFile(path),
    getCancellationToken: () => ({ isCancellationRequested: () => signal.aborted }),
  })
  try {
    const renamed =
      anchor < 0 ? [] : service.findRenameLocations(file, anchor, false, false, preferences)
    if (
      !renamed ||
      renamed.length !== locations.size ||
      renamed.some((item) => !locations.delete(item.fileName + ':' + item.textSpan.start))
    )
      throw Error('Rename conflict: symbol references would change')
    // An unchanged barrel can acquire a duplicate export through export *.
    const affected = new Set(files.keys())
    if (!p.partial)
      for (const key of files.keys()) for (const { name } of p.impact(key)) affected.add(name)
    for (const path of p.incompleteImpact ? p.files.keys() : affected) {
      signal.throwIfAborted()
      const diagnostics = (s: typeof service) => [
        ...s.getSyntacticDiagnostics(path),
        ...s.getSemanticDiagnostics(path),
      ]
      const after = diagnostics(service)
      if (!after.length) continue
      const issue = newDiagnostics(ts, diagnostics(p.service), after).next().value
      if (issue) throw Error('Rename conflict in ' + display(path) + ' (TS' + issue.code + ')')
    }
  } finally {
    service.dispose()
  }
}

function plan(p: Project, file: string | undefined, args: Request, signal: AbortSignal) {
  signal.throwIfAborted()
  const { service } = p
  const name = args.query
  if (!file || !name || !identifier(p, name))
    throw Error('Provide a path, position and a valid new identifier in query')
  const program = service.getProgram()
  const source = program?.getSourceFile(file)
  const offset = positionOf(source, args.line, args.column)
  const version = fingerprint(p, file, offset, name)
  if (args.version !== undefined && args.version !== version) throw stale()
  const info = service.getRenameInfo(file, offset, preferences)
  if (!info.canRename || info.fileToRename || !source) throw Error('Cannot rename this symbol')
  const { start, length } = info.triggerSpan
  const old = source.text.slice(start, start + length)
  if (!identifier(p, old) || name === old || offset < start || offset >= start + length)
    throw Error('Select an identifier and provide a different name')
  const locations = service.findRenameLocations(file, offset, false, false, preferences)
  if (!locations?.length || locations.length > 512)
    throw Error('Rename requires 1–512 semantic locations')
  const groups = new Map<string, Span[]>()
  for (const { fileName, textSpan, prefixText, suffixText } of locations) {
    if (!p.files.has(fileName)) throw Error('Rename would touch a file outside the source index')
    if (p.contracts.has(fileName))
      throw Error('TypeScript contract is read-only: ' + display(fileName))
    const ranges = groups.get(fileName) ?? []
    ranges.push({
      start: textSpan.start,
      end: textSpan.start + textSpan.length,
      text: (prefixText ?? '') + name + (suffixText ?? ''),
      prefix: prefixText?.length ?? 0,
    })
    groups.set(fileName, ranges)
  }
  if (groups.size > 24) throw Error('Rename affects more than 24 files')
  const edits = [...groups.keys()].sort().map((key) => {
    const original = p.files.get(key)!.text
    const ranges = groups.get(key)!
    if (ranges.some((r) => original.slice(r.start, r.end) !== old))
      throw Error('Ambiguous rename locations')
    return { key, path: display(key), original, content: combine(original, ranges).text, ranges }
  })
  checkPlan(p, edits, file, start, signal)
  const aliases = edits
    .filter((edit) => edit.ranges.some((range) => range.text.includes(' as ')))
    .map((edit) => edit.path)
  const note = aliases.length
    ? '\nImport/re-export aliases preserved in ' +
      aliases.join(', ') +
      '. Rename aliases separately if needed.'
    : ''
  return {
    edits,
    version,
    offset,
    name,
    summary:
      old +
      ' → ' +
      name +
      ' · ' +
      locations.length +
      ' locations in ' +
      edits.length +
      ' files' +
      note,
  }
}

export function previewRename(
  p: Project,
  file: string | undefined,
  args: Request & { limit: number },
  signal: AbortSignal,
) {
  const { edits, version, summary } = plan(p, file, args, signal)
  const rows = [
    p.complete
      ? 'version ' + version
      : '[partial index; cannot apply]' + (p.partial ? '' : ' Uninspected links.'),
    summary,
  ]
  for (const edit of edits.slice(0, args.limit)) {
    const first = edit.ranges[0]!
    const at = p.service
      .getProgram()!
      .getSourceFile(edit.key)!
      .getLineAndCharacterOfPosition(first.start)
    rows.push(
      edit.path + ':' + (at.line + 1) + ':' + (at.character + 1) + ' ×' + edit.ranges.length,
    )
  }
  if (edits.length > args.limit) rows.push('[truncated; raise limit]')
  return rows.join('\n')
}

export function registerRename(ctx: Context, root: string, p: Project) {
  const workspace = ctx.get('workspaceEdits')
  if (!workspace || workspace.root !== root) return
  ctx.effect(() =>
    ctx.tools.add(
      defineTool({
        name: 'rename',
        access: 'write',
        description: 'Apply matching code rename preview.',
        schema: z.strictObject({
          path: z.string().min(1).max(2048),
          line: z.int().positive(),
          column: z.int().positive(),
          query: z.string().min(1).max(128),
          version: z.string().regex(/^[a-f0-9]{16}$/),
        }),
        async run(args, { signal }) {
          const file = await p.sourceName(args.path, signal)
          await p.focus(signal, { file })
          if (!p.complete)
            throw Error('Cannot apply rename with a partial TypeScript index or uninspected links')
          const { edits, name, offset, version, summary } = plan(p, file, args, signal)
          const files = await workspace.prepare(edits, signal)
          await p.focus(signal, { file })
          if (!p.complete || fingerprint(p, file, offset, name) !== version) throw stale()
          const changed: string[] = []
          try {
            for (const edit of files) {
              await edit.apply()
              changed.push(edit.path)
            }
          } catch (error) {
            const stopped = files[changed.length]!.path
            if (error instanceof SnapshotCommitError) changed.push(stopped)
            if (!changed.length) throw error
            throw Error(
              (changed.length === files.length
                ? 'Rename published. Applied '
                : 'Partial rename. Applied ') +
                JSON.stringify(changed) +
                '. Stopped at ' +
                stopped +
                '. ' +
                errorText(error) +
                ' Review these files and undo snapshots in reverse order if enabled.',
              { cause: error },
            )
          } finally {
            if (changed.length) ctx.emit('code/renamed', changed, signal)
          }
          return summary + '\n' + changed.join('\n')
        },
      }),
    ),
  )
}
