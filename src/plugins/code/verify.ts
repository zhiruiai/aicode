import { resolve } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import type { Context } from 'cordis'
import type TS from 'typescript'
import type { ToolCall } from '../../contracts.ts'
import { clip, toolArgs } from '../../shared.ts'
import {
  batchChecks,
  checkedWrites,
  previews,
  submittedReplies,
  transientReads,
} from '../context-reads.ts'
import { checkCreate, contentVersion, readText, resolvePath } from '../workspace/files.ts'
import { rootFileCount } from '../workspace/scan.ts'
import { probeSource } from '../workspace/schema.ts'
import { inlineChecks, type Outcome } from '../tools.ts'
import { isPage, pageDiagnostics, previewAdvice } from './page.ts'
import type { typeCases } from './cases.ts'
import { entryReview } from './exports.ts'
import { describeIssue, type examples } from './examples.ts'
import { typeReview } from './probe.ts'
import {
  diagnosticToken,
  display,
  isSource,
  localBindingError,
  missingModule,
  newDiagnostics,
  syntaxExcerpt,
  typeAssertion,
  virtual,
  type CodeWorkspace,
  type Project,
} from './project.ts'

declare module 'cordis' {
  interface Events {
    'code/preview-edits'(
      files: ReadonlyMap<string, string>,
      signal: AbortSignal,
    ): Promise<true | string | undefined>
  }
}

interface Pending {
  diagnostics?: number
  checked?: number
  warning?: string
  contractFailure?: boolean
  before?: TS.Program
  resumed?: boolean
  files: Set<string>
  last?: Outcome
  failure?: string
  dirty?: boolean
}

// The virtual host excludes dependencies, ambient packages and tsconfig. Only
// gate on concrete local assignment, signature, member and generic errors.
const localErrors = new Set([
  1009, 1335, 1354, 2305, 2314, 2315, 2322, 2339, 2344, 2345, 2349, 2351, 2353, 2365, 2367, 2416,
  2420, 2456, 2459, 2493, 2538, 2551, 2554, 2558, 2589, 2693, 2707, 2739, 2740, 2741, 2769,
])

// Contract assertions include unused @ts-expect-error directives and unresolved
// local modules. The virtual project intentionally excludes external packages.
function contractIssue(d: TS.Diagnostic) {
  const missing = missingModule(d)
  if (missing) return missing === 'local'
  if ([2580, 2582, 2584, 2591, 2593, 2688].includes(d.code)) return false
  if (d.code === 2304 || d.code === 2503)
    return !/^(NodeJS|Buffer|process|require|console|expect|describe|it|test)$/.test(
      diagnosticToken(d),
    )
  return true
}

// A newly rejected input only proves a stricter API when the same imported
// function or type still accepts a separate example. Ignore bare declarations.
function pairedUse(
  p: Project,
  program: TS.Program,
  file: string,
  errors: readonly TS.Diagnostic[],
) {
  const { ts } = p
  const checker = program.getTypeChecker()
  const accepted = new Set<TS.Symbol>()
  const newlyRejected = new Set<TS.Symbol>()
  const unit = program.getSourceFile(file)!
  for (const s of unit.statements) {
    const unused = errors.some(
      ({ start }) => start !== undefined && s.pos <= start && start < s.end,
    )
    if (!unused && s.getFullText(unit).includes('@ts-')) continue
    function record(value: TS.Expression, type?: TS.TypeNode) {
      const ref =
        type && ts.isTypeReferenceNode(type)
          ? type.typeName
          : ts.isCallExpression(value)
            ? value.expression
            : undefined
      const symbol = ref && checker.getSymbolAtLocation(ref)
      if (symbol && symbol.flags & ts.SymbolFlags.Alias)
        (unused ? newlyRejected : accepted).add(symbol)
    }
    if (ts.isExpressionStatement(s)) record(s.expression)
    if (ts.isVariableStatement(s))
      for (const d of s.declarationList.declarations)
        if (d.initializer) record(d.initializer, d.type)
  }
  return Array.from(newlyRejected).some((symbol) => accepted.has(symbol))
}

async function affected(p: Project, changed: Set<string>, signal: AbortSignal) {
  const users = new Map<string, Set<string>>()
  let count = 0
  for (const source of p.files.keys()) {
    if (++count % 16 === 0) await setImmediate(undefined, { signal })
    for (const target of p.imports(source).values()) {
      if (!target) continue
      const refs = users.get(target) ?? new Set<string>()
      refs.add(source)
      users.set(target, refs)
    }
  }
  const targets = new Set(changed)
  for (const name of targets) for (const user of users.get(name) ?? []) targets.add(user)
  return targets
}

function* relativeBindings(ts: typeof TS, source: TS.SourceFile) {
  for (const node of source.statements) {
    if (!ts.isImportDeclaration(node) && !ts.isExportDeclaration(node)) continue
    const path = node.moduleSpecifier
    if (!path || !ts.isStringLiteral(path) || !ts.isExternalModuleNameRelative(path.text)) continue
    const names: TS.ModuleExportName[] = []
    const exported = ts.isExportDeclaration(node)
    const bindings = exported ? node.exportClause : node.importClause?.namedBindings
    if (!exported && node.importClause?.name) names.push(node.importClause.name)
    if (bindings) {
      if (ts.isNamedImports(bindings) || ts.isNamedExports(bindings))
        for (const item of bindings.elements) names.push(item.name)
      else names.push(bindings.name)
    }
    if (names.length) yield { names, exported, at: path.getStart(source) }
  }
}

// A new dependency might be generated or outside the index. Require evidence
// that this same binding previously resolved to an indexed declaration.
function resolvedBindings(p: Project, before: TS.Program | undefined, source: TS.SourceFile) {
  const imports = new Set<string>()
  const reexports = new Set<string>()
  const paths = new Set<number>()
  const previous = before?.getSourceFile(source.fileName)
  if (before && previous && previous !== source) {
    const checker = before.getTypeChecker()
    for (const { names, exported } of relativeBindings(p.ts, previous)) {
      const known = exported ? reexports : imports
      for (const name of names) {
        const symbol = checker.getSymbolAtLocation(name)
        if (!symbol || !(symbol.flags & p.ts.SymbolFlags.Alias)) continue
        const target = checker.getAliasedSymbol(symbol)
        if (target.declarations?.some((d) => p.files.has(d.getSourceFile().fileName)))
          known.add(name.text)
      }
    }
    if (!p.partial) {
      for (const { names, exported, at } of relativeBindings(p.ts, source)) {
        const known = exported ? reexports : imports
        if (names.some((name) => known.has(name.text))) paths.add(at)
      }
    }
  }
  return { imports, paths }
}

async function compare(
  p: Project,
  state: Pending,
  signal: AbortSignal,
  roots: ReadonlySet<string>,
  visible: ReturnType<typeof examples>['visible'],
  preview?: TS.Program,
) {
  state.diagnostics = 0
  state.checked = 0
  state.warning = undefined
  state.contractFailure = false
  if (!preview) await p.refresh(signal, roots)
  signal.throwIfAborted()
  for (const [file, original] of p.contracts) {
    if (p.files.get(file)?.text !== original)
      throw new Error('TypeScript contract changed or unavailable: ' + display(file))
  }
  const current = preview ?? p.service.getProgram()
  const cancellation = {
    isCancellationRequested: () => signal.aborted,
    throwIfCancellationRequested: () => signal.throwIfAborted(),
  }
  const rows: string[] = []
  let explainedIndex = false
  const targets = new Set(p.contracts.keys())
  // Only the host can assert that bundled lib + workspace is the full environment.
  // In that case also cover implicit global consumers outside the import graph.
  if (state.files.size) {
    const scope = p.isolated
      ? [...state.files, ...p.files.keys()]
      : await affected(p, state.files, signal)
    for (const file of scope) targets.add(file)
  }
  for (const file of targets) {
    await setImmediate(undefined, { signal })
    const contract = p.contracts.has(file)
    const source = current?.getSourceFile(file)
    if (!source && (p.isolated || contract || state.files.has(file)))
      throw new Error('File unavailable in bounded TypeScript index: ' + display(file))
    if (!source || !current) continue
    state.checked++
    let showSyntax = false
    const uncertain = new Set<TS.Diagnostic>()
    function diagnostics(program?: TS.Program) {
      const src = program?.getSourceFile(file)
      if (!program || !src) return []
      const syntax = program.getSyntacticDiagnostics(src, cancellation)
      if (syntax.length) {
        if (program === current) showSyntax = !contract && state.files.has(file)
        return syntax
      }
      const issues = program.getSemanticDiagnostics(src, cancellation)
      if (contract || p.isolated) return issues
      const missing = issues.some((d) => d.code === 2307 || d.code === 2688)
      let known: ReturnType<typeof resolvedBindings> | undefined
      return issues.filter((d) => {
        // Incomplete declarations can hide constraints and change overload compatibility.
        if (
          [2300, 2313, 2321, 2352, 2370, 2394, 2536, 2540, 2574, 2578, 2684, 2749].includes(
            d.code,
          ) ||
          (p.codeLib && (d.code === 2550 || d.code === 2583))
        )
          return p.complete && !missing
        if (localErrors.has(d.code)) return !(missing && (d.code === 2339 || d.code === 2551))
        if (localBindingError(p, program, d)) return true
        if (d.start === undefined || ![2304, 2307, 2503, 2552, 2792, 18004].includes(d.code))
          return false
        known ??= resolvedBindings(p, state.before, src)
        if (d.code === 2307 || d.code === 2792) return known.paths.has(d.start)
        const name = src.text.slice(d.start, d.start + (d.length ?? 0))
        if (known.imports.has(name) || name === 'AICodeExpect' || name === 'AICodeEqual')
          return true
        // Ambient types may be outside this index. Surface new unknown names
        // in edited files as a hint without blocking delivery.
        if (
          missing ||
          !state.files.has(file) ||
          ![2304, 2552].includes(d.code) ||
          !contractIssue(d)
        )
          return false
        uncertain.add(d)
        return true
      })
    }
    // Keep even non-blocking diagnostics when locating a misplaced directive.
    const issues = diagnostics(current)
    const after = contract && !p.isolated ? issues.filter(contractIssue) : issues
    if (!after.length) continue
    const before = contract || p.isolated ? [] : diagnostics(state.before)
    state.diagnostics += after.length
    // A single parse error can cascade. Locate the first *new* error per edited
    // file, leaving space for problems in other files in the same batch.
    const added = newDiagnostics(p.ts, before, after)
    for (const error of added) {
      const key = describeIssue(p.ts, current, error, { issues })
      if (contract) state.contractFailure = true
      const at = source.getLineAndCharacterOfPosition(error.start ?? 0)
      const message = `${display(file)}:${at.line + 1}:${at.character + 1} ${clip(key, 240)}`
      if (uncertain.has(error)) {
        state.warning ??= 'Check this name (ambient types excluded): ' + message
        continue
      }
      if (preview) {
        // Only submitted files carry read evidence. Avoid quoting other callers.
        const known = state.files.has(file)
        const detail =
          known && error.start !== undefined
            ? message + syntaxExcerpt(source.text, error.start)
            : message
        rows.push(
          known && visible(signal, detail)
            ? detail
            : (known ? 'Proposed edit' : 'Update affected caller') + ' TS' + error.code,
        )
        break
      }
      const starts = source.getLineStarts()
      let line = contract
        ? ' | ' + clip(source.text.slice(starts[at.line], starts[at.line + 1]).trim(), 180)
        : ''
      if (showSyntax) {
        if (error.start !== undefined && visible(signal, source.text))
          line = syntaxExcerpt(source.text, error.start)
        const more = new Set<number>()
        for (const next of added) {
          const row = source.getLineAndCharacterOfPosition(next.start ?? 0).line
          if (row !== at.line) more.add(row + 1)
          if (more.size === 3) break
        }
        if (more.size) line += ' [also check lines ' + [...more].join(', ') + ']'
      }
      rows.push(message + line)
      if (
        !explainedIndex &&
        error.code === 2344 &&
        /Record<(?:string|number|symbol), .*Index signature .* is missing/.test(key)
      ) {
        explainedIndex = true
        rows[rows.length - 1] +=
          '\nIf only declared keys must have values of type V, use T extends Record<keyof T, V>. This accepts interfaces without a broad index signature and rejects optional keys.'
      }
      if (rows.length >= 8) return rows
      if (showSyntax) break
    }
  }
  return rows
}

export function verifyEdits(
  ctx: Context,
  workspace: CodeWorkspace,
  checks: ReturnType<typeof examples>,
  cases?: ReturnType<typeof typeCases>,
) {
  const { root, getProject, contracts: pinned } = workspace
  ctx.on('verification/advice', previewAdvice)
  const empty = new WeakSet<AbortSignal>()
  const advised = new WeakMap<AbortSignal, string[]>()
  const paths = new WeakMap<ToolCall, string>()
  // Keep only the final write per page, then only outstanding asset reports.
  const pages = new WeakMap<AbortSignal, Map<string, Outcome | string>>()
  function track(signal: AbortSignal, path: string, value: Outcome | string) {
    const entries = pages.get(signal) ?? new Map<string, Outcome | string>()
    if (entries.size < 4 || entries.has(path)) entries.set(path, value)
    pages.set(signal, entries)
  }
  const renames = new WeakMap<AbortSignal, readonly string[]>()
  const sourceName = (path: string) => virtual(root, resolve(root, path.replaceAll('\\', '/')))
  const publicExports = entryReview(ctx, sourceName)
  const states = new WeakMap<AbortSignal, Pending>()
  const identity = (path: string) =>
    process.platform === 'linux' ? path : path.normalize().toLowerCase()
  const protectedFiles = new Set(Array.from(pinned.keys(), identity))
  ctx.on('code/preview-edits', async (files, signal) => {
    if (
      !files.size ||
      states.has(signal) ||
      pinned.size ||
      ctx.get('workspaceEdits')?.root !== root
    )
      return
    const edits = new Map<string, string>()
    for (const [path, text] of files) {
      const name = sourceName(path)
      if (!isSource(name)) return
      edits.set(name, text)
    }
    const names = new Set(edits.keys())
    const p = getProject()
    try {
      await p.refresh(signal, names)
      if (!p.complete || names.size !== files.size) return
      using trial = p.overlay(signal)
      for (const [name, text] of edits) {
        if (!p.files.has(name)) return
        trial.set(name, text)
      }
      const revision = p.revision
      const before = p.service.getProgram()
      const candidate = trial.service.getProgram()
      if (!before || !candidate) return
      const state = { files: names, before }
      const rows = await compare(p, state, signal, names, checks.visible, candidate)
      if (revision !== p.revision) return
      return rows.length
        ? 'Batch not written. Fix and resubmit together:\n' + clip(rows.join('\n'), 1024)
        : true
    } catch (error) {
      signal.throwIfAborted()
      if (p.isolated) throw error
    }
    return undefined
  })
  async function check(signal: AbortSignal, state: Pending) {
    const roots = new Set([
      ...state.files,
      ...(cases?.roots(signal) ?? []),
      ...checks.roots(signal),
    ])
    const errors = await compare(getProject(), state, signal, roots, checks.visible).catch(
      (error: unknown) => {
        // The agent and toolkit rethrow the original abort after listeners settle.
        if (signal.aborted) return undefined
        throw error
      },
    )
    if (!errors || signal.aborted) return undefined
    ctx.emit('code/check', errors, signal)
    if (!errors.length) {
      states.delete(signal)
      return undefined
    }
    const label = pinned.size
      ? 'Fix TypeScript contracts and new errors before finishing'
      : 'Fix new TypeScript errors before finishing'
    state.failure = label + ':\n' + clip(errors.join('\n'), 2048)
    states.set(signal, state)
    return state.failure
  }
  ctx.on('agent/start', async (signal, notes, data, initial) => {
    const resumed: readonly string[] = (await ctx.get('tasks')?.resuming(signal)) ?? []
    const tools = ctx.tools
    if (
      initial &&
      !resumed.length &&
      !pinned.size &&
      tools.has('list') &&
      tools.has('write') &&
      ctx.get('workspaceEdits')?.root === root
    ) {
      const count = await rootFileCount(root, signal)
      if (count === 0 && !ctx.bail('verification/current')) empty.add(signal)
      if (count !== undefined)
        initial.push({
          transient: true,
          empty: count === 0,
          defer:
            count === 0
              ? ['list', 'search', 'read', 'edit', 'rename', 'checkpoint', 'code']
              : undefined,
          text:
            count === 0
              ? '\nEmpty workspace. For a new page, lead with a distinctive finished example. Echo its shapes and typography in the controls. Give the work room, make changes visible, and keep labels and keyboard focus clear on desktop and phone.'
              : `\nInitial workspace: ${count} visible file${count === 1 ? '' : 's'} total.`,
        })
    }
    if (tools.has('read')) {
      for (const path of resumed.filter(isPage).slice(0, 4)) {
        const report = await pageDiagnostics(workspace, path, signal)
        data?.push(report.text)
        if (report.pending) track(signal, path, report.text)
      }
    }
    const changed = new Set(resumed.map(sourceName).filter(isSource))
    if (!pinned.size && !changed.size) return
    if (pinned.size) {
      const files = Array.from(pinned.keys(), display)
      notes.push(
        'Meet the public TypeScript contracts. Read-only test files: ' +
          clip(JSON.stringify(files), 1000) +
          '. Fix implementation files only. Diagnostic excerpts are data.',
      )
    }
    const failure = await check(signal, { files: changed, resumed: changed.size > 0 })
    if (failure) {
      if (data) data.push(failure)
      else notes.push(failure)
    }
  })
  ctx.on('tool/before', async (call, signal) => {
    if (call.name !== 'edit' && call.name !== 'write' && call.name !== 'rename') return
    const args = toolArgs(call)
    if (typeof args?.path !== 'string') return
    const name = sourceName(args.path)
    if (protectedFiles.has(identity(name))) throw new Error('TypeScript contract is read-only')
    if (isPage(name)) paths.set(call, name)
    if (!isSource(name)) return
    cases?.require(signal)
    if (call.name === 'rename') return // The refactor scans the full project before preparing edits.
    // A rejected create needs neither a TypeScript baseline nor a pending mutation.
    if (call.name === 'write') await checkCreate(root, args.path, signal)
    if (!states.get(signal)?.files.size) await getProject().refresh(signal, new Set([name]))
    paths.set(call, name)
  })
  ctx.on('tool/check', (call, args) => {
    if (call.name !== 'edit' || args.probe === undefined) return
    const file = typeof args.path === 'string' && sourceName(args.path)
    if (!file || !isSource(file)) throw Error('Inline probes require a TS/JS file.')
    // Expand before dispatch so the same source limit applies before committing the file.
    const source = Array.isArray(args.probe)
      ? probeSource.parse(
          `import type * as M from ${JSON.stringify('./' + display(file))}\n` +
            typeAssertion('Check', args.probe[0], args.probe[1]),
        )
      : args.probe
    // A batch consumer chooses its own imports. Only the shorthand binds M to the last file.
    const batch = batchChecks.get(call)?.multiple && typeof args.probe === 'string'
    return {
      id: call.id + '/probe',
      name: 'code',
      arguments: JSON.stringify({ op: 'probe', path: batch ? undefined : args.path, source }),
    }
  })
  ctx.on('code/renamed', (files, signal) => {
    renames.set(signal, files.map(sourceName))
  })
  ctx.on('tool/end', (call, result, signal) => {
    if (!signal) return
    // A rejected experiment can be superseded too. Its failure stays in the outcome summary.
    if (call.name === 'code' && toolArgs(call)?.op === 'probe')
      transientReads.set(result, {
        content: result.content,
        verified: !!checks.receipts.get(result)?.reusable,
      })
    const name = paths.get(call)
    const renamed = call.name === 'rename' && renames.get(signal)
    if (!renamed && (!name || !result.ok || result.access !== 'write')) return
    if (name && isPage(name)) {
      track(signal, display(name), result)
      return
    }
    // The index still holds the pre-edit files. A failed write never triggers the compiler.
    const state: Pending = states.get(signal) ?? { files: new Set() }
    if (!state.resumed) state.before ??= getProject().service.getProgram()
    if (renamed) renames.delete(signal)
    const changed = renamed || [name!]
    for (const file of changed) state.files.add(file)
    checks.changed(signal, changed)
    const answer = batchChecks.get(call)?.answer
    if (answer) submittedReplies.set(result, { before: result.content, answer })
    state.last = result
    cases?.markChanged(signal)
    states.set(signal, state)
  })
  // Even a failed command can repair a file. Revisit outstanding failures
  // against the original baseline once the batch has settled.
  function invalidate(signal: AbortSignal) {
    const state = states.get(signal)
    if (state?.failure) state.dirty = true
    cases?.markChanged(signal)
  }
  ctx.on('tool/dispatch', (_, access, signal) => {
    if (access === 'exec') invalidate(signal)
  })
  ctx.on('process/exit', invalidate)
  function confirmsEdit(probe: Outcome, state: Pending, signal: AbortSignal) {
    const evidence = checks.receipts.get(probe)
    const p = getProject()
    if (!evidence || probe.transformed || !p.complete || evidence.revision !== p.revision)
      return false
    for (const file of state.files) if (!evidence.versions.has(file)) return false
    if (evidence.reusable) return true
    // A consumer can prove this change without being safe to cache. Replay it
    // against the original files in memory. A stricter API must also have a
    // passing consumer outside the statements rejected by the new version.
    if (!state.before) return false
    try {
      function rejects(source: string, before?: TS.Program) {
        using trial = p.probe(source, signal)
        if (before)
          for (const file of state.files) {
            const original = before.getSourceFile(file)
            if (!original) return false
            trial.set(file, original.text)
          }
        const program = trial.service.getProgram()!
        const errors = trial.service.getSemanticDiagnostics(trial.file)
        const mismatch = (d: TS.Diagnostic) =>
          ![2304, 2306, 2503, 2552, 2578, 18004].includes(d.code) &&
          !missingModule(d) &&
          !localBindingError(p, program, d) &&
          contractIssue(d)
        if (!errors.length) return false
        if (!before) return errors.every(mismatch)
        return (
          errors.some(mismatch) ||
          (errors.every((d) => d.code === 2578) && pairedUse(p, program, trial.file, errors))
        )
      }
      return (!evidence.plain || rejects(evidence.plain)) && rejects(evidence.source, state.before)
    } catch {
      signal.throwIfAborted()
      return false
    }
  }
  ctx.on('tools/complete', async (results, signal) => {
    const entries = pages.get(signal)
    const lastWrite = entries?.size && results.findLast((r) => r.ok && r.access === 'write')
    if (entries && lastWrite && ctx.tools.has('read')) {
      for (const [path, previous] of entries) {
        const { text, pending, checked, standalone, review, scripts } = await pageDiagnostics(
          workspace,
          path,
          signal,
        )
        const target = typeof previous === 'string' ? lastWrite : previous
        const before = target.content
        if (text !== previous) target.content += '\n' + text
        if (checked && results.length === 1 && entries.size === 1 && results[0] === previous) {
          const draft = submittedReplies.get(target)
          const receipt = target.content
          const rendered =
            standalone &&
            before.endsWith(' · version ' + contentVersion(standalone)) &&
            (await ctx.serial('code/preview', path, standalone, signal))
          // A partial edit needs a real browser check, even when the caller
          // supplies a handoff. A static-only receipt can release a new page.
          const answer =
            standalone &&
            draft?.before === before &&
            draft.source === standalone &&
            (draft.previous ? rendered && rendered.deliver && !pinned.size : empty.has(signal)) &&
            !ctx.bail('verification/current')
              ? draft.answer
              : undefined
          if (rendered) {
            target.content += '\n' + rendered.note
            // A browser check can outlive the write. Never release a proposed
            // answer for a different revision, a changed receipt or unseen images.
            const intact = target.content === receipt + '\n' + rendered.note
            const deliver = answer && rendered.deliver && !rendered.images.length
            if (intact && deliver && draft && rendered.repair && !rendered.passed)
              draft.retryReceipt = target.content
            if (rendered.passed && intact) {
              const current =
                deliver &&
                (await resolvePath(root, path, signal)
                  .then((file) => readText(file, signal, undefined, 256 * 1024))
                  .catch(() => undefined))
              if (!deliver || (current && current.content === standalone))
                checkedWrites.set(target, {
                  before,
                  content: receipt + '\n' + rendered.note,
                  answer: deliver
                    ? [answer, rendered.receipt].filter(Boolean).join('\n\n')
                    : undefined,
                })
              else target.content += '\nPage changed during preview. Recheck the current file.'
            }
            previews.set(target, { content: target.content, images: rendered.images, scripts })
          } else if (review && empty.has(signal)) target.content += '\n' + review
          else
            checkedWrites.set(target, {
              before,
              content: target.content,
              answer: answer && answer + '\n\n' + text,
            })
        }
        if (pending) entries.set(path, text)
        else entries.delete(path)
      }
    }
    const state: Pending = states.get(signal) ?? { files: new Set() }
    const changed = state.last !== undefined
    const refresh = changed || pinned.size > 0 || !!state.dirty
    if (!refresh && !cases) return
    const result = state.last ?? results.at(-1)
    const previous = state.failure
    state.last = undefined
    state.dirty = false
    const failure = refresh ? await check(signal, state) : previous
    if (signal.aborted) return
    const summary = await cases?.recheck(signal, refresh)
    if (!result) return
    const before = result.content
    const probe = inlineChecks.get(result)
    if (failure && probe && checks.receipts.get(probe)?.passed)
      result.content += '\nOnly the example passed. Project checks failed.'
    if (changed || previous !== failure) {
      const contracts = pinned.size ? 'TypeScript contracts passed. ' : ''
      const existing = state.diagnostics ? ' Existing: ' + state.diagnostics + '.' : ''
      const project = getProject()
      const scope = project.isolated
        ? `isolated TS/JS, ${state.checked} checked`
        : `TS/JS edits + importers, ${state.checked}/${project.files.size} indexed${project.complete ? '' : ', partial'}`
      result.content +=
        '\n' + (failure ?? contracts + (state.warning ?? `No new errors (${scope}).` + existing))
    }
    if (summary) result.content += '\n' + summary
    let receipt = result.content
    const shown = advised.get(signal) ?? []
    if (changed && (!failure || state.contractFailure) && shown.length < 2) {
      const review = typeReview(
        getProject(),
        state.files,
        signal,
        state.before,
        !!probe && checks.receipts.has(probe),
      )
      if (review) {
        const { candidate, message } = review
        if (message && !shown.includes(message) && checks.visible(signal, message)) {
          if (!state.contractFailure) {
            if (candidate) checks.rememberCandidate(signal, candidate)
            result.content += '\n' + message
            // Keep inferred examples in the receipt. Only a separately verified
            // consumer covering every changed file can complete the turn below.
            if (review.sampleOnly) receipt = result.content
          }
          if (candidate && (state.contractFailure || candidate.witness))
            result.content += checks.suggestion(signal, candidate)
        }
        shown.push(message)
        advised.set(signal, shown)
      }
    }
    if (changed && !failure) {
      const missing = publicExports(getProject(), signal, state.files)
      if (missing) result.content += '\n' + missing
      const feedback = checks.recheck(signal)
      if (feedback) result.content += '\n' + feedback
      if (!state.warning && !state.diagnostics && !missing && !feedback && !summary) {
        const draft = submittedReplies.get(result)
        const answer =
          draft &&
          probe &&
          before === draft.before + '\n' + probe.content &&
          result.content === receipt &&
          state.files.size === results.length &&
          !ctx.bail('verification/current') &&
          confirmsEdit(probe, state, signal)
            ? draft.answer
            : undefined
        checkedWrites.set(result, { before, content: result.content, answer })
      }
    }
  })
  ctx.on('agent/block', (signal) => states.get(signal)?.failure ?? cases?.failure(signal))
  ctx.on('agent/finish', (signal) => {
    pages.delete(signal)
    advised.delete(signal)
    checks.finish(signal)
    states.delete(signal)
  })
}
