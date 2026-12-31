import type { Context } from 'cordis'
import { z } from 'zod'
import { defineTool, toolParameters, type ToolSpec } from '../../contracts.ts'
import { clip } from '../../shared.ts'
import { confirmGroup } from '../context-reads.ts'
import { fitOutput, maxToolOutput, pagedRead } from '../tools.ts'
import { filePosition, probeSource } from '../workspace/schema.ts'
import { display, positionOf, type CodeWorkspace, type Project } from './project.ts'
import { describeIssue, examples } from './examples.ts'
import { isPage, pageDiagnostics } from './page.ts'
import { previewRename, registerRename } from './rename.ts'
import { retrieve } from './retrieve.ts'
import { registerMap, repositoryMap } from './map.ts'

declare module 'cordis' {
  interface Events {
    'code/navigation'(tool: ToolSpec): ToolSpec | undefined
  }
}

const schema = z.strictObject({
  op: z.enum([
    'symbols',
    'definition',
    'references',
    'callers',
    'callees',
    'diagnostics',
    'graph',
    'impact',
    'readImpact',
    'retrieve',
    'map',
    'probe',
    'rename',
    'renamePublic',
  ]),
  source: probeSource.optional(),
  ...filePosition.partial().shape,
  query: z.string().trim().min(1).max(200).optional(),
  limit: z.int().min(1).max(50).default(12),
})

export const codeOperation = schema.shape.op

// Return declarations that can be fed into the next hierarchy query. An
// incoming call's first use site is also useful when opening the caller.
function* calls(p: Project, file: string, offset: number, direction: 'callers' | 'callees') {
  const { service, ts } = p
  const program = service.getProgram()
  for (const { fileName, textSpan } of service.getDefinitionAtPosition(file, offset) ?? []) {
    if (!p.files.has(fileName)) continue
    if (direction === 'callers') {
      for (const { from, fromSpans } of service.provideCallHierarchyIncomingCalls(
        fileName,
        textSpan.start,
      )) {
        if (!p.files.has(from.file)) continue
        const first = fromSpans[0]
        if (!first) continue
        const module = from.kind === ts.ScriptElementKind.scriptElement
        const site = program?.getSourceFile(from.file)?.getLineAndCharacterOfPosition(first.start)
        const use = site ? ` call ${site.line + 1}:${site.character + 1}` : ''
        const label =
          'caller ' +
          (module ? '(module)' : from.name) +
          use +
          (fromSpans.length > 1 ? ' ×' + fromSpans.length : '')
        yield { name: from.file, at: module ? first.start : from.selectionSpan.start, label }
      }
    } else {
      for (const { to } of service.provideCallHierarchyOutgoingCalls(fileName, textSpan.start)) {
        if (p.files.has(to.file))
          yield { name: to.file, at: to.selectionSpan.start, label: 'callee ' + to.name }
      }
    }
  }
}

function* answers(p: Project, args: z.output<typeof schema>, file?: string) {
  const { ts, service } = p
  const { op, query, line, column } = args
  const names = file ? [file] : p.files.keys()
  if (op === 'retrieve') {
    if (!query) throw new Error('Provide query terms for retrieval')
    yield* retrieve(p, query, args.limit + 1, file)
    return
  }
  if (op === 'impact') {
    if (!file) throw new Error('Provide path for impact')
    for (const { name, via, hops } of p.impact(file)) {
      yield `${hops} ${display(name)} -> ${display(via)}`
    }
    return
  }
  if (op === 'graph') {
    for (const name of names) {
      for (const [specifier, target] of p.imports(name)) {
        const label = target ? display(target) : 'external/unresolved ' + clip(specifier, 160)
        yield `${display(name)} -> ${label}`
      }
    }
    return
  }
  const program = service.getProgram()
  function at(name: string, offset: number, details?: string) {
    const source = program?.getSourceFile(name)
    if (!source) throw new Error('Source unavailable: ' + display(name))
    const { line, character } = source.getLineAndCharacterOfPosition(offset)
    const starts = source.getLineStarts()
    const text = details ?? source.text.slice(starts[line], starts[line + 1]).trim()
    return `${display(name)}:${line + 1}:${character + 1} ${clip(text, 300)}`
  }
  if (op === 'definition' || op === 'references' || op === 'callers' || op === 'callees') {
    if (!file || !line || !column) throw new Error('Provide path, line and column (1-based)')
    const offset = positionOf(program?.getSourceFile(file), line, column)
    if (op === 'callers' || op === 'callees') {
      const seen = new Set<string>()
      for (const site of calls(p, file, offset, op)) {
        const row = at(site.name, site.at, site.label)
        if (seen.has(row)) continue
        seen.add(row)
        yield row
      }
      return
    }
    const items =
      op === 'definition'
        ? service.getDefinitionAtPosition(file, offset)
        : service.getReferencesAtPosition(file, offset)
    for (const item of items ?? []) {
      if (p.files.has(item.fileName)) yield at(item.fileName, item.textSpan.start)
    }
  } else if (op === 'symbols' && query) {
    const scanner = ts.createScanner(ts.ScriptTarget.Latest, true)
    for (const item of service.getNavigateToItems(query, args.limit + 1, file, false, true)) {
      const entry = p.files.get(item.fileName)
      if (!entry) continue
      // NavigateTo spans begin at the declaration (often "export"). Return
      // a position the caller can feed straight into a references request.
      const { start, length } = item.textSpan
      scanner.setText(entry.text, start, length)
      let offset = start
      while (scanner.scan() !== ts.SyntaxKind.EndOfFileToken) {
        if (scanner.getTokenText() === item.name) {
          offset = scanner.getTokenStart()
          break
        }
      }
      yield at(item.fileName, offset, item.kind + ' ' + item.name)
    }
  } else {
    for (const name of names) {
      if (op === 'symbols') {
        for (const item of service.getNavigationTree(name).childItems ?? []) {
          if (item.nameSpan) yield at(name, item.nameSpan.start, item.kind + ' ' + item.text)
        }
      } else {
        const issues = [
          ...service.getSyntacticDiagnostics(name),
          ...service.getSemanticDiagnostics(name),
        ]
        for (const issue of issues)
          yield at(name, issue.start ?? 0, describeIssue(ts, program, issue, { issues }))
      }
    }
  }
}

export async function registerTools(
  ctx: Context,
  workspace: CodeWorkspace,
  { repoMap, checking, testFirst }: { repoMap: boolean; checking: boolean; testFirst: boolean },
) {
  const { getProject } = workspace
  if (repoMap) registerMap(ctx, getProject)
  const checks = examples(ctx, getProject, checking)
  if (checking) {
    const { verifyEdits } = await import('./verify.ts')
    const cases = testFirst ? (await import('./cases.ts')).typeCases(ctx, getProject) : undefined
    verifyEdits(ctx, workspace, checks, cases)
  }
  const description =
    (checking
      ? 'TS/JS edits recheck indexed importers and examples. For complex generics prefer precise overloads over unsafe casts. '
      : 'TS/JS. ') +
    'readImpact(path): preview importers only (direct tool). impact: paths. map(query/path), retrieve(query), diagnostics(path) incl. HTML. Preview renamePublic for API + callers, rename keeps re-exports. 1-based line,column. query=new name.'
  const tool = defineTool({
    name: 'code',
    access: 'read',
    schema,
    description:
      description +
      ' probe(source): ./ imports, AICodeExpect<AICodeEqual<A,B>>. query expands alias.',
    async run(args, context) {
      const { signal } = context
      if (args.op === 'probe') {
        if (!args.source || args.line || args.column)
          throw new Error('Use {op:"probe",source:"..."} with ./ imports. Omit line and column.')
        const target = args.path ? await getProject().sourceName(args.path, signal) : undefined
        return checks.run(context, args.source, args.limit, args.query, target)
      } else if (args.source !== undefined)
        throw new Error('Use op="probe" for source or diagnostics(path) for a file.')
      if (args.op === 'diagnostics' && args.path && isPage(args.path))
        return (await pageDiagnostics(workspace, args.path, signal, args.limit)).text
      if (args.op === 'map' && (args.line || args.column || (args.path && args.query)))
        throw new Error('map expects an optional path or query and limit')
      const p = getProject()
      const file = args.path ? await p.sourceName(args.path, signal) : undefined
      const query =
        !file && (args.op === 'symbols' || args.op === 'retrieve' || args.op === 'map')
          ? args.query
          : undefined
      await p.focus(signal, { file, query })
      signal.throwIfAborted()
      if (file && !p.files.has(file)) throw new Error('File not in bounded JS/TS index')
      if (args.op === 'readImpact') {
        if (!file) throw new Error('Provide path for readImpact')
        const paths: string[] = []
        const notes: string[] = []
        for (const { name } of p.impact(file)) {
          if (paths.length === Math.min(8, args.limit)) {
            notes.push('[truncated]')
            break
          }
          paths.push(display(name))
        }
        if (p.partial || p.incompleteImpact) notes.push('[partial index]')
        const results = await ctx.tools.reads(context).batch(
          paths.map((path) => ({ name: 'read', args: JSON.stringify({ path, limit: 30 }) })),
          signal,
        )
        if (results.length && results.every((r) => !r.ok)) throw Error(results[0]!.content)
        if (!results.length) return notes.join('\n') || '(none)'
        const labels = paths.concat(notes).join('\n')
        const budget = (cap: number) =>
          Math.min(1000, Math.floor((cap - labels.length) / paths.length) - 1)
        return pagedRead(
          context,
          (cap) => {
            const size = budget(cap)
            if (size <= 0) return clip(labels + '\n[truncated]', cap)
            return results
              .map((r, i) => paths[i] + '\n' + fitOutput(r, size))
              .concat(notes)
              .join('\n')
          },
          (result) => {
            if (!notes.length && results.every((r) => r.content.length <= budget(maxToolOutput)))
              confirmGroup(result, results, paths)
          },
        )
      }
      if (args.op === 'map')
        return repositoryMap(p, signal, { file, query, limit: args.limit }) || '(none)'
      if (args.op === 'rename' || args.op === 'renamePublic')
        return previewRename(p, file, args, signal)
      const rows: string[] = []
      let remaining = 23000
      for (const row of answers(p, args, file)) {
        remaining -= row.length + 1
        if (rows.length === args.limit || remaining < 0) {
          rows.push('[truncated]')
          break
        }
        rows.push(row)
      }
      if (p.partial || (args.op === 'impact' && p.incompleteImpact)) rows.push('[partial index]')
      return rows.join('\n') || '(none)'
    },
  })
  ctx.effect(() => ctx.tools.add(tool))
  let navigation: ToolSpec | undefined
  ctx.on('code/navigation', (spec) => {
    if (spec.parameters !== tool.parameters) return
    return (navigation ??= {
      name: tool.name,
      description,
      parameters: toolParameters(
        schema.omit({ source: true }).extend({ op: schema.shape.op.exclude(['probe']) }),
      ),
    })
  })
  registerRename(ctx, workspace.root, getProject)
}
