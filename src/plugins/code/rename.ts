import { createHash } from 'node:crypto'
import type { Context } from 'cordis'
import type { RenameLocation } from 'typescript'
import { z } from 'zod'
import { defineTool } from '../../contracts.ts'
import { errorText } from '../../shared.ts'
import type { Replacement } from '../workspace/approval.ts'
import { combine } from '../workspace/edit.ts'
import { SnapshotCommitError } from '../workspace/files.ts'
import { filePosition } from '../workspace/schema.ts'
import { display, localBindingError, newDiagnostics, positionOf, type Project } from './project.ts'

type Request = { line?: number; column?: number; query?: string; version?: string; op?: string }
type Span = Replacement & { prefix: number }
type Edit = { key: string; path: string; original: string; content: string; ranges: Span[] }
const preferences = { allowRenameOfImportPath: false, providePrefixAndSuffixTextForRename: true }
const stale = () => Error('Stale rename version. Use the version from a fresh code rename preview.')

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

// TS stops at a bare re-export by synthesizing "newName as oldName".
// Follow that binding only for a public migration. Keep explicit aliases,
// shorthand property keys and destructuring edits from the language service.
function sites(
  service: Project['service'],
  file: string,
  offset: number,
  follow: boolean,
  signal: AbortSignal,
) {
  const found = new Map<string, RenameLocation>()
  function visit(path: string, at: number) {
    signal.throwIfAborted()
    const refs = service.findRenameLocations(path, at, false, false, preferences)
    if (!refs?.length || refs.length > 512) throw Error('Rename requires 1–512 semantic locations')
    for (const ref of refs) {
      const id = ref.fileName + ':' + ref.textSpan.start
      if (!found.has(id)) found.set(id, ref)
      if (found.size > 512) throw Error('Rename exceeds 512 semantic locations')
    }
  }
  visit(file, offset)
  if (follow) {
    for (const [id, ref] of found) {
      if (!ref.suffixText?.startsWith(' as ')) continue
      visit(ref.fileName, ref.textSpan.start)
      found.set(id, { ...ref, suffixText: undefined })
    }
  }
  return [...found.values()]
}

// A rename can silently capture a local binding without any compiler error.
// Resolve the transformed symbol in an isolated overlay and require exactly
// the same source references, accounting for shorthand and import aliases.
function checkPlan(
  p: Project,
  edits: Edit[],
  file: string,
  position: number,
  follow: boolean,
  signal: AbortSignal,
) {
  using trial = p.overlay(signal)
  const { service } = trial
  const locations = new Set<string>()
  const affected = new Set<string>()
  let anchor = -1
  for (const { key, ranges, content } of edits) {
    affected.add(key)
    trial.set(key, content)
    let delta = 0
    for (const range of ranges) {
      const next = range.start + delta + range.prefix
      if (key === file && range.start === position) anchor = next
      locations.add(key + ':' + next)
      delta += range.text.length - (range.end - range.start)
    }
  }
  const renamed = anchor < 0 ? [] : sites(service, file, anchor, follow, signal)
  const unexpected = renamed.some(({ fileName, textSpan }) => {
    if (locations.delete(fileName + ':' + textSpan.start)) return false
    // A read-only contract can already import the requested, still missing API.
    // Accept only bindings at a prior missing-export diagnostic. Never edit it.
    if (!follow || !p.contracts.has(fileName)) return true
    affected.add(fileName)
    const defs = p.service.getDefinitionAtPosition(fileName, textSpan.start)
    if (defs?.length !== 1 || defs[0]!.fileName !== fileName) return true
    const program = p.service.getProgram()
    return (
      !program ||
      !p.service
        .getSemanticDiagnostics(fileName)
        .some((d) => d.start === defs[0]!.textSpan.start && localBindingError(p, program, d))
    )
  })
  if (unexpected || locations.size) throw Error('Rename conflict: symbol references would change')
  // An unchanged barrel can acquire a duplicate export through export *.
  if (!p.partial)
    for (const { key } of edits) for (const { name } of p.impact(key)) affected.add(name)
  for (const path of p.incompleteImpact ? p.files.keys() : affected) {
    signal.throwIfAborted()
    const diagnostics = (s: typeof service) => [
      ...s.getSyntacticDiagnostics(path),
      ...s.getSemanticDiagnostics(path),
    ]
    const after = diagnostics(service)
    if (!after.length) continue
    const issue = newDiagnostics(p.ts, diagnostics(p.service), after).next().value
    if (issue) throw Error('Rename conflict in ' + display(path) + ' (TS' + issue.code + ')')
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
  // Bind the scope to the preview so apply needs only the returned version.
  const local = fingerprint(p, file, offset, name)
  const follow =
    args.op === 'renamePublic' || (args.version !== undefined && args.version !== local)
  const scope = follow ? 'public:' + name : name
  const version = follow ? fingerprint(p, file, offset, scope) : local
  if (args.version !== undefined && args.version !== version) throw stale()
  const info = service.getRenameInfo(file, offset, preferences)
  if (!info.canRename || info.fileToRename || !source) throw Error('Cannot rename this symbol')
  const { start, length } = info.triggerSpan
  const old = source.text.slice(start, start + length)
  if (!identifier(p, old) || name === old || offset < start || offset >= start + length)
    throw Error('Select an identifier and provide a different name')
  // Starting at a bare import or barrel can make TS preserve the old API.
  // Use a unique same-name declaration only if its migration includes this site.
  const defs = follow ? service.getDefinitionAtPosition(file, offset) : undefined
  const origin = defs?.length === 1 && defs[0]!.fileName !== file ? defs[0] : undefined
  const anchor = origin?.fileName ?? file
  const position = origin?.textSpan.start ?? start
  const locations = sites(service, anchor, position, follow, signal)
  if (
    origin &&
    (!locations.some((r) => r.fileName === file && r.textSpan.start === start) ||
      p.files.get(anchor)?.text.slice(position, position + origin.textSpan.length) !== old)
  )
    throw Error('Explicit alias. Preview renamePublic at the original declaration.')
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
  checkPlan(p, edits, anchor, position, follow, signal)
  const aliases = edits
    .filter((edit) => edit.ranges.some((range) => range.text.includes(' as ')))
    .map((edit) => edit.path)
  const note = aliases.length
    ? '\nImport/re-export aliases preserved in ' +
      aliases.join(', ') +
      '. Preview renamePublic to update re-exports and callers together.'
    : ''
  return {
    edits,
    version,
    offset,
    scope,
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

export function registerRename(ctx: Context, root: string, getProject: () => Project) {
  const workspace = ctx.get('workspaceEdits')
  if (!workspace || workspace.root !== root) return
  ctx.effect(() =>
    ctx.tools.add(
      defineTool({
        name: 'rename',
        access: 'write',
        description: 'Apply version from code rename or renamePublic preview only.',
        schema: filePosition.extend({
          query: z.string().min(1).max(128),
          version: z.string().regex(/^[a-f0-9]{16}$/),
        }),
        async run(args, { signal }) {
          const p = getProject()
          const file = await p.sourceName(args.path, signal)
          await p.focus(signal, { file })
          if (!p.complete)
            throw Error('Cannot apply rename with a partial TypeScript index or uninspected links')
          const { edits, scope, offset, version, summary } = plan(p, file, args, signal)
          const files = await workspace.prepare(edits, signal)
          await p.focus(signal, { file })
          if (!p.complete || fingerprint(p, file, offset, scope) !== version) throw stale()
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
