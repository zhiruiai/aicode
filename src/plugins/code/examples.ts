import type { Context } from 'cordis'
import type TS from 'typescript'
import type { ToolContext } from '../../contracts.ts'
import { clip } from '../../shared.ts'
import { confirmResult, type Outcome } from '../tools.ts'
import { candidateChecks, type Candidate } from './candidate.ts'
import { independent } from './independent.ts'
import { optionalGroup } from './optional.ts'
import {
  diagnosticText,
  display,
  expandAlias,
  localBindingError,
  missingModule,
  referencedAlias,
  syntaxExcerpt,
  type Project,
} from './project.ts'

// Follow only concrete aliases in the example. A generic wrapper would
// require substitution, and a union or conditional can change the result.
function concreteReference(
  ts: typeof TS,
  checker: TS.TypeChecker,
  unit: TS.SourceFile,
  type: TS.TypeNode,
) {
  for (let depth = 0; depth < 8; depth++) {
    if (ts.isParenthesizedTypeNode(type)) {
      type = type.type
      continue
    }
    if (!ts.isTypeReferenceNode(type)) return
    const alias = referencedAlias(ts, checker, type)
    if (!alias || checker.getSymbolAtLocation(alias.name)?.declarations?.length !== 1) return
    if (alias.getSourceFile() !== unit || alias.typeParameters || type.typeArguments)
      return { type, alias }
    type = alias.type
  }
  return undefined
}

interface IssueContext {
  issues?: readonly TS.Diagnostic[]
  length?: number
  expression?: string
  locate?: (type: TS.TypeNode) => string
}

function injected(alias: TS.TypeAliasDeclaration, name: string, length?: number) {
  return length !== undefined && alias.name.text === name && alias.getStart() >= length
}

export function describeIssue(
  ts: typeof TS,
  program: TS.Program | undefined,
  issue: TS.Diagnostic,
  { issues, length, expression, locate }: IssueContext = {},
) {
  if (issue.code === 2578 && issue.file && issues) {
    const detail = negativeExample(ts, issue.file, issue, issues, length)
    if (detail) return 'TS2578 Unused @ts-expect-error' + detail
  }
  const diagnostic = () =>
    length === undefined ? diagnosticText(ts, issue) : clip(diagnosticText(ts, issue), 300)
  // TS2344 often reports only "false does not satisfy true". Show the two
  // operands, but assign roles only for the helpers we supplied.
  if (issue.code !== 2344 || !program || !issue.file || issue.start === undefined)
    return diagnostic()
  const checker = program.getTypeChecker()
  const start = issue.start
  const unit = issue.file
  function visit(node: TS.Node): string | undefined {
    if (node.pos > start || start >= node.end) return
    if (
      !(ts.isTypeReferenceNode(node) || ts.isParenthesizedTypeNode(node)) ||
      node.getStart() !== start
    )
      return ts.forEachChild(node, visit)
    if (!ts.isTypeReferenceNode(node.parent)) return
    const assertion = referencedAlias(ts, checker, node.parent)
    if (assertion?.getSourceFile() !== unit) return
    const ref = concreteReference(ts, checker, unit, node)
    if (ref?.alias.getSourceFile() !== unit || ref.type.typeArguments?.length !== 2) return
    const [actual, expected] = ref.type.typeArguments.map((arg) =>
      clip(
        checker.typeToString(checker.getTypeFromTypeNode(arg), arg, ts.TypeFormatFlags.InTypeAlias),
        220,
      ),
    )
    if (actual === expected) return
    if (!injected(assertion, 'AICodeExpect', length) || !injected(ref.alias, 'AICodeEqual', length))
      return `${diagnostic()} | ${clip(ref.alias.name.text, 60)}<${actual}, ${expected}>`
    const location = locate?.(ref.type.typeArguments[0]!) ?? ''
    const label = expression ? clip(expression, 160) : 'TS' + issue.code
    return `${label} | actual: ${actual} | expected: ${expected}${location}`
  }
  return visit(unit) ?? diagnostic()
}

// Only follow assertions actually used in the example. A bare declaration
// of an assertion helper must not replace the last meaningful probe.
function assertions(
  p: Project,
  program: TS.Program,
  unit: TS.SourceFile,
  length: number,
  edited?: ReadonlySet<string>,
) {
  const { ts } = p
  const checker = program.getTypeChecker()
  function checksEdit(node: TS.Node): boolean {
    if (ts.isTypeReferenceNode(node) && node.typeArguments?.length) {
      const alias = referencedAlias(ts, checker, node)
      const args = node.typeArguments
      // A sibling tuple element or an unconstrained helper argument can
      // mention an edit without taking part in the assertion.
      if (
        alias &&
        (alias.getSourceFile() === unit || p.files.has(alias.getSourceFile().fileName)) &&
        alias.typeParameters?.some(
          (param, i) =>
            param.constraint &&
            ts.isLiteralTypeNode(param.constraint) &&
            param.constraint.literal.kind === ts.SyntaxKind.TrueKeyword &&
            args[i] &&
            check(args[i]),
        )
      )
        return true
    }
    return ts.forEachChild(node, checksEdit) ?? false
  }
  function touchesEdit(node: TS.Node): boolean {
    // A local alias such as Output = F<42> can be the asserted operand.
    if (ts.isTypeReferenceNode(node) && !node.typeArguments) {
      const target = concreteReference(ts, checker, unit, node)
      if (target && edited?.has(target.alias.getSourceFile().fileName)) return true
    }
    if (ts.isIdentifier(node)) {
      const symbol = checker.getSymbolAtLocation(node)
      if (symbol && symbol.flags & ts.SymbolFlags.Alias) {
        const target = checker.getAliasedSymbol(symbol)
        if (target.declarations?.some((d) => edited?.has(d.getSourceFile().fileName))) return true
      }
    }
    return ts.forEachChild(node, touchesEdit) ?? false
  }
  let found = false
  let dependent = false
  function check(node: TS.Node) {
    found = true
    // Only the injected comparator has known operand roles. A public alias
    // of the tested API cannot independently confirm its own result.
    const ref = ts.isTypeNode(node) && concreteReference(ts, checker, unit, node)
    if (ref && ref.alias.getSourceFile() === unit && injected(ref.alias, 'AICodeEqual', length)) {
      const [actual, expected] = ref.type.typeArguments ?? []
      if (!actual || !expected) return false
      const verdict = independent(p, checker, actual, expected)
      if (verdict !== true) {
        dependent ||= verdict === 'dependent'
        return false
      }
      node = actual
    }
    return !!edited?.size && touchesEdit(node)
  }
  const consumer = unit.statements.some((node) =>
    ts.isTypeAliasDeclaration(node)
      ? checksEdit(node.type)
      : ts.isVariableStatement(node) &&
        node.declarationList.declarations.some((d) => !!d.type && !!d.initializer && check(d)),
  )
  return { found, consumer, dependent: dependent && !consumer }
}

// Only comment directives affect TypeScript. A string literal mentioning a
// directive should never count as a negative assertion or suppress a check.
function withoutDirectives(ts: typeof TS, source: string) {
  if (!source.includes('@ts-')) return
  const scan = ts.createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.Standard, source)
  let plain = source
  for (let kind = scan.scan(); kind !== ts.SyntaxKind.EndOfFileToken; kind = scan.scan()) {
    if (
      kind !== ts.SyntaxKind.SingleLineCommentTrivia &&
      kind !== ts.SyntaxKind.MultiLineCommentTrivia
    )
      continue
    const comment = scan.getTokenText()
    if (/@ts-(?:ignore|nocheck)\b/i.test(comment))
      throw Error(
        'Remove diagnostic suppressions from probes. Use // @ts-expect-error for negative examples.',
      )
    const offset = comment.search(/@ts-expect-error\b/)
    if (offset >= 0) {
      const at = scan.getTokenPos() + offset
      plain = plain.slice(0, at) + ' ' + plain.slice(at + 1)
    }
  }
  return plain === source ? undefined : plain
}

// An unused negative directive may be above the wrong line of a multiline
// example. Check the entire statement before calling it an accepted input.
function negativeExample(
  ts: typeof TS,
  unit: TS.SourceFile,
  issue: TS.Diagnostic,
  issues: readonly TS.Diagnostic[],
  length = unit.end,
) {
  if (issue.start === undefined) return ''
  const pos = issue.start
  const node = unit.statements.find((s) => s.pos <= pos && s.getStart(unit) > pos)
  if (!node || node.end > length) return ''
  const start = node.getStart(unit)
  const other = issues.find((d) => d.start !== undefined && d.start >= start && d.start < node.end)
  if (other) {
    const line = unit.getLineAndCharacterOfPosition(other.start!).line + 1
    return ' | TS' + other.code + ' is on line ' + line + '. Check directive placement.'
  }
  if (/@ts-/.test(unit.text.slice(pos + (issue.length ?? 0), node.end))) return ''
  const generic =
    ts.isTypeAliasDeclaration(node) &&
    ts.isTypeReferenceNode(node.type) &&
    node.type.typeArguments?.length
  return (
    ' | Compiler accepted: ' +
    clip(node.getText(unit).replace(/\s+/g, ' '), 140) +
    (generic ? '. To reject a type argument, use a constraint. Returning never permits it.' : '')
  )
}

interface Probe {
  source: string
  roots: ReadonlySet<string>
  limit: number
  target?: string
}

// An imported type can silently become any even when the file resolves.
// Inspect only the workspace sources actually loaded by this example.
export function dependencyIssue(p: Project, service: TS.LanguageService, signal: AbortSignal) {
  const program = service.getProgram()!
  for (const { fileName } of program.getSourceFiles()) {
    if (!p.files.has(fileName)) continue
    signal.throwIfAborted()
    let issue: TS.Diagnostic | undefined = service.getSyntacticDiagnostics(fileName)[0]
    if (!issue && Array.from(p.imports(fileName).keys()).some(p.ts.isExternalModuleNameRelative))
      issue = service
        .getSemanticDiagnostics(fileName)
        .find((d) => missingModule(d) === 'local' || localBindingError(p, program, d))
    if (issue) return display(fileName) + ': ' + clip(diagnosticText(p.ts, issue), 200)
  }
  return undefined
}

function inspect(
  p: Project,
  signal: AbortSignal,
  { source, roots, limit, target }: Probe,
  query?: string,
  edited?: ReadonlySet<string>,
) {
  const plain = withoutDirectives(p.ts, source)
  const negative = !!plain
  using probe = p.probe(source, signal)
  const { file, service } = probe
  const program = service.getProgram()!
  const syntax = service.getSyntacticDiagnostics(file)
  const issues = syntax.length ? syntax : service.getSemanticDiagnostics(file)
  const unit = program.getSourceFile(file)!
  // Syntax errors are local to the disposable example. Editing imports
  // cannot repair them, so never replay a malformed probe.
  const tests = syntax.length ? undefined : assertions(p, program, unit, source.length, edited)
  const circular = !issues.length && !negative && tests?.dependent
  const watchable = !syntax.length && !circular && (negative || !!tests?.found)
  const shown = new Set<TS.TypeAliasDeclaration>()
  function locate(type: TS.TypeNode) {
    if (shown.size >= 2) return ''
    const alias = concreteReference(p.ts, program.getTypeChecker(), unit, type)?.alias
    if (!alias || shown.has(alias)) return ''
    const source = alias.getSourceFile()
    if (source === unit || !p.files.has(source.fileName)) return ''
    const path = display(source.fileName)
    if (path.length > 120 || !/^[\p{L}\p{N}_.@/-]+$/u.test(path)) return ''
    shown.add(alias)
    const at = source.getLineAndCharacterOfPosition(alias.name.getStart(source))
    return ` | left type declared at ${path}:${at.line + 1}:${at.character + 1}`
  }
  // A single parse error can produce a cascade. Show where it starts.
  const rows = issues.slice(0, syntax.length ? 1 : limit).map((issue) => {
    const pos = issue.start ?? 0
    const at = unit.getLineAndCharacterOfPosition(pos)
    const report =
      `${display(file)}:${at.line + 1}:${at.character + 1} ` +
      describeIssue(p.ts, program, issue, { issues, length: source.length, locate })
    return syntax.length ? report + syntaxExcerpt(source, pos) : report
  })
  if (issues.length > rows.length) rows.push('[truncated]')
  if (!issues.length && query) rows.push(query + ' = ' + expandAlias(p.ts, program, file, query))
  // A true/false alias (or a comment describing the expected value) compiles
  // either way. Show what the compiler inferred and leave real assertions intact.
  const declarations = unit.statements.filter((s) => s.getStart(unit) < source.length)
  const observation =
    !issues.length &&
    !circular &&
    !watchable &&
    declarations.every(
      (s) =>
        p.ts.isImportDeclaration(s) ||
        p.ts.isExportDeclaration(s) ||
        p.ts.isInterfaceDeclaration(s) ||
        (p.ts.isVariableStatement(s) &&
          s.modifiers?.some((m) => m.kind === p.ts.SyntaxKind.DeclareKeyword) &&
          s.declarationList.declarations.every((d) => !d.initializer)) ||
        p.ts.isTypeAliasDeclaration(s) ||
        p.ts.isEmptyStatement(s),
    ) &&
    declarations.some(
      (s) =>
        p.ts.isTypeAliasDeclaration(s) &&
        !s.typeParameters &&
        !p.ts.isLiteralTypeNode(s.type) &&
        !p.ts.isToken(s.type),
    )
  if (observation && !query) {
    for (const s of declarations) {
      if (!p.ts.isTypeAliasDeclaration(s) || s.typeParameters) continue
      if (rows.length >= Math.min(6, limit)) {
        rows.push('[truncated]')
        break
      }
      rows.push(clip(s.name.text + ' = ' + expandAlias(p.ts, program, file, s.name.text), 180))
    }
  }
  const versions = new Map<string, string>()
  for (const entry of program.getSourceFiles()) {
    const version = p.files.get(entry.fileName)?.version
    if (version) versions.set(entry.fileName, version)
  }
  // A path asserts coverage. It must never add an unrelated file to the example.
  if (target && !versions.has(target))
    throw Error('Probe did not load the requested path. Import it from the workspace root using ./')
  // Resolution can change without the importing file changing (e.g. a new
  // part.ts taking precedence over part/index.ts). Keep only path metadata.
  const imports = new Map(Array.from(versions.keys(), (name) => [name, p.imports(name)]))
  const dependency = syntax.length ? undefined : dependencyIssue(p, service, signal)
  if (dependency) rows.unshift('Probe inconclusive. ' + dependency)
  else if (circular)
    rows.unshift('Probe inconclusive. Use an expected type independent of the tested API.')
  const inconclusive =
    !!dependency || !!circular || issues.some((issue) => missingModule(issue) !== undefined)
  const resolved =
    p.complete &&
    versions.size > 0 &&
    roots.size > 0 &&
    !inconclusive &&
    Array.from(imports.values()).every((edges) => !Array.from(edges.values()).includes(undefined))
  const candidates = new Map(Array.from(roots, (name) => [name, p.files.get(name)?.version]))
  const reusable = !!tests?.consumer && !query && !negative && !issues.length && resolved
  return {
    source,
    roots,
    target,
    versions,
    watchable,
    candidates,
    imports,
    revision: p.revision,
    limit,
    resolved,
    reusable,
    plain,
    comparable: resolved && !issues.length && !query && !observation && !tests?.dependent,
    observation: observation && !inconclusive,
    alternative: negative && watchable ? optionalGroup(p, program, unit, issues) : undefined,
    inconclusive,
    passed: !issues.length && !inconclusive,
    detail: rows.join('\n'),
  }
}

type Example = ReturnType<typeof inspect>

export const verifiedProbe = 'TypeScript probe passed. Reuse this result only for unchanged inputs.'

function changedInputs(p: Project, previous: Example) {
  if (p.revision === previous.revision) return false
  if (previous.inconclusive) return true
  for (const entries of [previous.candidates, previous.versions]) {
    for (const [name, version] of entries) if (p.files.get(name)?.version !== version) return true
  }
  for (const [file, imports] of previous.imports) {
    const current = p.imports(file)
    if (imports === current) continue
    for (const [specifier, target] of imports) if (target !== current.get(specifier)) return true
  }
  return false
}

/** Model examples are advisory. Neither an old assumption nor a failed
 * experiment may override a user contract or prevent a valid answer. */
export function examples(ctx: Context, getProject: () => Project, verify: boolean) {
  const receipts = new WeakMap<Outcome, Example>()
  const saved = new WeakMap<AbortSignal, Example>()
  // Keep at most one independent, previously verified consumer for a fresh
  // regression check. Only the latest example can ever answer a cache hit.
  const prior = new WeakMap<AbortSignal, Example>()
  const edited = new WeakMap<AbortSignal, Set<string>>()
  const candidates = new WeakMap<AbortSignal, { candidate: Candidate; sampled: boolean }>()
  function finish(signal: AbortSignal) {
    edited.delete(signal)
    saved.delete(signal)
    prior.delete(signal)
    candidates.delete(signal)
  }
  ctx.on('agent/steer', finish)
  const { visible, suggestion } = candidateChecks(ctx, getProject)
  function advice(signal: AbortSignal, result: Example) {
    if (!result.watchable || result.inconclusive) return ''
    const alternate = result.alternative
    result.alternative = undefined
    const entry =
      alternate && verify && ctx.tools.has('edit')
        ? { candidate: alternate, sampled: false }
        : candidates.get(signal)
    if (!entry) return ''
    const { candidate } = entry
    if (result.versions.get(candidate.file) !== candidate.version) return ''
    // Suppress repeated alternative advice without upgrading it into proof.
    result.reusable = false
    // Compare at most one passing example and one subsequent failing
    // refinement. Neither outcome changes the requirements or the disk.
    if (result.passed) {
      if (entry.sampled) return ''
      entry.sampled = true
    } else candidates.delete(signal)
    const fix = suggestion(signal, candidate, result.source)
    if (!fix) return ''
    ctx.emit('code/alternative', result.passed ? 'also-passed' : 'fixes-failure', signal)
    if (!result.passed) return fix
    return (
      '\nThis probe accepts both versions. Check ' +
      candidate.example +
      ' against the requirement. Add an assertion with an independent expected type before concluding.'
    )
  }
  function replay(signal: AbortSignal, previous: Example, earlier = false) {
    const result = inspect(
      getProject(),
      signal,
      earlier ? { ...previous, limit: 1 } : previous,
      undefined,
      edited.get(signal),
    )
    if (!earlier || result.resolved)
      ctx.emit('code/probe', { passed: result.passed, recheck: true }, signal)
    return result
  }
  function regression(p: Project, signal: AbortSignal) {
    const previous = prior.get(signal)
    if (!previous || !p.complete || !changedInputs(p, previous)) return ''
    try {
      const result = replay(signal, previous, true)
      if (!result.resolved) {
        prior.delete(signal)
        return 'Earlier assertion recheck unavailable. Check dependencies.'
      }
      prior.set(signal, result)
      if (!result.passed)
        return (
          'An earlier model assertion previously passed and now fails. Check for a regression against the requirement. ' +
          clip(result.detail, 480)
        )
      if (!previous.passed) return 'Earlier model assertion passes again.'
    } catch {
      signal.throwIfAborted()
      prior.delete(signal)
      return 'Earlier assertion recheck unavailable.'
    }
    return ''
  }
  return {
    visible,
    suggestion,
    receipts,
    changed(signal: AbortSignal, files: Iterable<string>) {
      const paths = edited.get(signal) ?? new Set<string>()
      for (const file of files) paths.add(file)
      edited.set(signal, paths)
      ctx.emit('code/edited', signal, paths.size)
    },
    rememberCandidate(signal: AbortSignal, candidate: Candidate) {
      candidates.set(signal, { candidate, sampled: false })
    },
    async run(
      context: ToolContext,
      source: string,
      limit: number,
      query?: string,
      target?: string,
    ) {
      const { signal } = context
      const confirm = (example: Example, text: string) =>
        confirmResult(context, text, (result) => receipts.set(result, example))
      const p = getProject()
      const roots = p.probeImports(source)
      // Empty relative roots alone miss some re-exports. Refresh on any possible
      // module syntax, path, escape or reference directive, even in comments.
      const workspace = roots.size || /import|export|module|require|[\\/]/.test(source)
      if (workspace) await p.refresh(signal, roots)
      signal.throwIfAborted()
      // Only reuse a verified successful assertion. Always refresh the real
      // workspace first, even for a byte-identical call in the same task.
      const last = saved.get(signal)
      if (
        last?.reusable &&
        !query &&
        last.source === source &&
        (!target || last.versions.has(target)) &&
        last.limit === limit &&
        p.complete &&
        last.revision === p.revision
      ) {
        // A target asserts coverage, not a different program. Rechecks must
        // enforce the latest requested path even when the assertion is cached.
        last.target = target
        ctx.emit('code/probe', { passed: true, recheck: false, cached: true }, signal)
        return confirm(last, 'TypeScript probe passed (reused, unchanged inputs).')
      }
      const result = inspect(p, signal, { source, roots, limit, target }, query, edited.get(signal))
      const tracked = verify && roots.size && result.watchable
      if (tracked) {
        if (last?.reusable && last.source !== source) prior.set(signal, last)
        if (prior.get(signal)?.source === source) prior.delete(signal)
        saved.set(signal, result)
      }
      ctx.emit(
        'code/probe',
        { passed: result.passed, recheck: false, ...(result.observation && { observation: true }) },
        signal,
        verify ? result.versions.size : undefined,
      )
      const text = result.observation
        ? 'Inferred only, no assertion checked.\n' + result.detail
        : result.passed
          ? ('TypeScript probe passed. ' + result.detail).trimEnd()
          : result.inconclusive
            ? result.detail
            : 'TypeScript probe failed.\n' +
              result.detail +
              (tracked
                ? '\nResolve this mismatch or explain it before finishing. Related edits recheck the probe.'
                : '')
      // Keep the scope visible even if a long diagnostic is clipped.
      const scope = result.versions.size
        ? ''
        : 'Isolated example. No workspace file was checked or changed. ' +
          (result.passed && !result.observation && ctx.tools.has('edit')
            ? 'For requested changes, edit the file and verify with ./ imports.\n'
            : 'Use ./ imports to check saved code.\n')
      const review = advice(signal, result)
      if (!review && result.reusable) return confirm(result, verifiedProbe)
      // A batch can import through a public entry. The verifier checks every edited file.
      if (!review && result.comparable && !candidates.has(signal)) return confirm(result, text)
      return (
        scope + clip(text, 23000) + review + (workspace && p.partial ? '\n[partial index]' : '')
      )
    },
    roots(signal: AbortSignal) {
      const last = saved.get(signal)
      const older = prior.get(signal)
      return [last, older].flatMap((item) => (item ? [...item.roots, ...item.versions.keys()] : []))
    },
    recheck(signal: AbortSignal) {
      const previous = saved.get(signal)
      if (!previous) return
      const p = getProject()
      const notice = regression(p, signal)
      const report = (text: string) => [text, notice].filter(Boolean).join('\n')
      if (!changedInputs(p, previous))
        // An explicit probe in this batch may have run on the new version
        // before the compiler discovered the alternate condition.
        return report(advice(signal, previous))
      try {
        const result = replay(signal, previous)
        saved.set(signal, result)
        return report(
          (result.passed
            ? 'Probe recheck passed.'
            : 'Probe recheck (model example): ' + clip(result.detail, 700)) +
            advice(signal, result) +
            (p.partial ? ' [partial index]' : ''),
        )
      } catch {
        signal.throwIfAborted()
        return report('Probe recheck unavailable.')
      }
    },
    finish,
  }
}
