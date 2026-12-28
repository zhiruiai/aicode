import type { Context } from 'cordis'
import type TS from 'typescript'
import { z } from 'zod'
import { defineTool } from '../../contracts.ts'
import { clip } from '../../shared.ts'
import { describeIssue } from './examples.ts'
import type { TypeCaseReport } from './index.ts'
import type { Project } from './project.ts'

const text = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine((value) => value.isWellFormed())
const schema = z.strictObject({
  setup: text(1600),
  cases: z
    .array(
      z.strictObject({
        name: text(64).refine((value) => !/[\p{Cc}\p{Bidi_Control}]/u.test(value)),
        actual: text(768),
        expected: text(768),
      }),
    )
    .min(1)
    .max(8),
  reason: text(320).optional(),
})
type Input = z.output<typeof schema>
interface Suite {
  definition: Input
  source: string
  roots: ReadonlySet<string>
  failure?: string
}

function prepare(p: Project, definition: Input): Suite {
  const { setup, cases } = definition
  if (new Set(cases.map((c) => c.name)).size !== cases.length)
    throw Error('Give every type case a distinct name.')
  if (
    [setup, ...cases.flatMap((c) => [c.actual, c.expected])].some((s) =>
      /@ts-|\/\/\/|\bAICode/.test(s),
    )
  )
    throw Error('Omit directives and reserved AICode helpers. Provide plain types.')
  const roots = p.probeImports(setup)
  if (!roots.size) throw Error('Import the public API from a local module in setup.')
  const lines = cases.map(
    ({ actual, expected }, i) =>
      `type AICodeCase${i} = AICodeExpect<AICodeEqual<${actual}, ${expected}>>`,
  )
  const source = [setup, ';', ...lines].join('\n')
  if (source.length > 8192) throw Error('Shorten the type cases to fit 8192 characters.')
  return { definition, source, roots }
}

function reference(ts: typeof TS, checker: TS.TypeChecker, unit: TS.SourceFile, node: TS.Node) {
  // typeof Module.run and (typeof Module)['run'] name the same export.
  if (ts.isIndexedAccessTypeNode(node)) {
    const object = checker.getTypeFromTypeNode(node.objectType)
    const module = object.getSymbol()
    if (!module || !(module.flags & ts.SymbolFlags.Module)) return
    const key = checker.getTypeFromTypeNode(node.indexType)
    if (!key.isStringLiteral()) return
    const imported = unit.statements.some(
      (s) => ts.isImportDeclaration(s) && checker.getSymbolAtLocation(s.moduleSpecifier) === module,
    )
    return { symbol: object.getProperty(key.value), imported }
  }
  if (ts.isImportTypeNode(node) && node.qualifier)
    return { symbol: checker.getSymbolAtLocation(node.qualifier), imported: false }
  const name = ts.isTypeReferenceNode(node)
    ? node.typeName
    : ts.isTypeQueryNode(node)
      ? node.exprName
      : undefined
  if (!name) return
  let root = name
  while (ts.isQualifiedName(root)) root = root.left
  const origin = checker.getSymbolAtLocation(root)?.declarations?.[0]
  const imported =
    origin &&
    origin.getSourceFile() === unit &&
    (ts.isImportSpecifier(origin) || ts.isImportClause(origin) || ts.isNamespaceImport(origin))
  return { symbol: checker.getSymbolAtLocation(name), imported }
}

// Box<Input> tests Box, not its input. On the expected side even a nested
// reference to Box matters. Compare symbols rather than instantiated types.
function independent(
  p: Project,
  checker: TS.TypeChecker,
  actual: TS.TypeNode,
  expected: TS.TypeNode,
) {
  const { ts } = p
  const unit = actual.getSourceFile()
  const tested = new Set<TS.Symbol>()
  let remaining = 2048
  function scan(type: TS.TypeNode, checkingExpected: boolean) {
    const seen = new Map<TS.Node, boolean>()
    function visit(node: TS.Node): boolean {
      const cached = seen.get(node)
      if (cached !== undefined) return cached
      if (--remaining < 0) return false
      seen.set(node, false)
      const ref = reference(ts, checker, unit, node)
      let symbol = ref?.symbol
      if (symbol && symbol.flags & ts.SymbolFlags.Alias) {
        const target = checker.getAliasedSymbol(symbol)
        // Unresolved imports share an unknown target until the file exists.
        if (target.declarations?.length) symbol = target
      }
      let found = false
      if (!checkingExpected && ref?.imported) {
        if (symbol) tested.add(symbol)
        found = true
      } else if (checkingExpected && symbol && tested.has(symbol)) {
        found = true
      } else {
        const alias = symbol?.declarations?.find(ts.isTypeAliasDeclaration)
        if (
          alias &&
          (alias.getSourceFile() === unit ||
            (checkingExpected && p.files.has(alias.getSourceFile().fileName)))
        )
          found = visit(alias.type)
        if (!found)
          ts.forEachChild(node, (child) => {
            if (visit(child)) found = true
            return remaining < 0 || (checkingExpected && found)
          })
      }
      seen.set(node, found)
      return found
    }
    return visit(type)
  }
  const valid = scan(actual, false) && !scan(expected, true)
  return remaining < 0 ? 'limit' : valid
}

function evaluate(p: Project, signal: AbortSignal, suite: Suite, recheck: boolean) {
  const {
    source,
    definition: { setup, cases },
  } = suite
  const { ts } = p
  using probe = p.probe(source, signal)
  const { service, file } = probe
  const program = service.getProgram()!
  const unit = program.getSourceFile(file)!
  const checker = program.getTypeChecker()
  const syntax = service.getSyntacticDiagnostics(file)[0]
  if (syntax)
    throw Error(
      'Invalid setup or case type. ' +
        describeIssue(ts, program, syntax, { length: source.length }),
    )
  const statements = unit.statements.filter(
    (node) => node.getStart(unit) < source.length && !ts.isEmptyStatement(node),
  )
  const assertions = statements.splice(-cases.length)
  const failed = new Set<number>()
  const details: string[] = []
  for (const node of statements) {
    if (ts.isTypeAliasDeclaration(node) && !node.name.text.startsWith('AICode')) continue
    if (
      !ts.isImportDeclaration(node) ||
      !node.importClause ||
      !ts.isStringLiteral(node.moduleSpecifier) ||
      !node.moduleSpecifier.text.startsWith('./')
    )
      throw Error('Setup accepts local ./ imports and type aliases only.')
  }
  for (const [i, c] of cases.entries()) {
    const node = assertions[i]
    const error =
      'Use an imported API type and an independent expected type in ' + JSON.stringify(c.name)
    if (
      !node ||
      !ts.isTypeAliasDeclaration(node) ||
      node.name.text !== 'AICodeCase' + i ||
      node.getStart(unit) < setup.length ||
      !ts.isTypeReferenceNode(node.type)
    )
      throw Error(error)
    const equal = node.type.typeArguments?.[0]
    if (!equal || !ts.isTypeReferenceNode(equal) || equal.typeArguments?.length !== 2)
      throw Error(error)
    const [actual, expected] = equal.typeArguments
    if (
      !actual ||
      !expected ||
      actual.getText(unit) !== c.actual ||
      expected.getText(unit) !== c.expected ||
      c.actual === c.expected
    )
      throw Error(error)
    const valid = independent(p, checker, actual, expected)
    if (valid !== true) {
      const issue = valid === 'limit' ? 'Simplify the aliases in ' + JSON.stringify(c.name) : error
      if (!recheck) throw Error(issue)
      failed.add(i)
      details.push(issue)
    }
    for (const ref of [node.type, equal]) {
      const decl = checker.getSymbolAtLocation(ref.typeName)?.declarations?.[0]
      if (!decl || decl.getSourceFile() !== unit || decl.getStart(unit) < source.length)
        throw Error('Reserved type helper must remain private.')
    }
  }
  for (const issue of service.getSemanticDiagnostics(file)) {
    const pos = issue.start ?? 0
    const index = assertions.findIndex((node) => node.pos <= pos && pos < node.end)
    if (index < 0) cases.forEach((_, i) => failed.add(i))
    else failed.add(index)
    if (details.length < 4)
      details.push(
        (index < 0 ? 'setup' : JSON.stringify(cases[index]!.name)) +
          ' ' +
          describeIssue(ts, program, issue, {
            length: source.length,
            expression: cases[index]?.actual,
          }),
      )
  }
  const total = cases.length
  const summary = {
    total,
    passed: total - failed.size,
    failed: cases.filter((_, i) => failed.has(i)).map((c) => c.name),
  }
  const heading =
    'Type cases ' +
    summary.passed +
    '/' +
    total +
    ' passed.' +
    (p.partial ? ' [partial index]' : '')
  return { summary, text: heading + (failed.size ? '\n' + clip(details.join('\n'), 1500) : '') }
}

/** Keep the initial expectations separate from throwaway probes and operator contracts. */
export function typeCases(ctx: Context, getProject: () => Project) {
  const active = new WeakMap<AbortSignal, Suite>()
  const missing = new WeakSet<AbortSignal>()
  const pending = new WeakSet<AbortSignal>()
  const instruction =
    'Before editing TS/JS, call type_cases once with 3-5 focused public API checks. Test distinct requirements. For generics include a mixed union and edge types such as never. A failing baseline is expected. Then batch all related edits including exports. Rechecks are automatic.'
  function check(signal: AbortSignal, suite: Suite, phase: TypeCaseReport['phase']) {
    const { summary, text } = evaluate(getProject(), signal, suite, phase === 'recheck')
    suite.failure = summary.failed.length ? 'Fix type cases before finishing:\n' + text : undefined
    active.set(signal, suite)
    missing.delete(signal)
    pending.delete(signal)
    const report: TypeCaseReport = { phase, ...summary }
    if (phase === 'revision') report.reason = suite.definition.reason
    ctx.emit('code/cases', report, signal)
    return text
  }
  const tool = defineTool({
    name: 'type_cases',
    directOnly: true,
    access: 'read',
    description:
      'Define 1-8 exact TS type checks. setup: ./ imports and optional type aliases. Example case: {name:"literal",actual:"Box<1>",expected:"{value:1}"}. Fix code on failure. Only to correct mistaken tests resubmit all names with reason.',
    schema,
    async run(input, { signal }) {
      const p = getProject()
      const suite = prepare(p, input)
      await p.refresh(signal, suite.roots)
      signal.throwIfAborted()
      const previous = active.get(signal)
      if (previous) {
        if (
          previous.source === suite.source &&
          previous.definition.cases.every((c, i) => input.cases[i]?.name === c.name)
        )
          return check(signal, previous, 'recheck')
        const dropped = previous.definition.cases
          .filter((c) => !input.cases.some((v) => v.name === c.name))
          .map((c) => c.name)
        if (!input.reason || dropped.length)
          throw Error(
            'Revisions need a reason and must retain all original case names.' +
              (dropped.length ? ' Missing: ' + JSON.stringify(dropped) : '') +
              ' For temporary checks use code probe.',
          )
      }
      return check(signal, suite, previous ? 'revision' : 'baseline')
    },
  })
  ctx.effect(() => ctx.tools.add(tool))
  // A failed command may already have changed files. Invalidate before
  // dispatch, then refresh once after this batch has settled.
  ctx.on('tool/dispatch', (_, access, signal) => {
    if (access === 'exec' && active.has(signal)) pending.add(signal)
  })
  ctx.on('prompt/extend', (notes, tools) => {
    if (tools.some((t) => t.name === tool.name)) notes.push(instruction)
  })
  ctx.on('agent/finish', (signal) => {
    active.delete(signal)
    missing.delete(signal)
    pending.delete(signal)
  })
  return {
    require(signal: AbortSignal) {
      if (active.has(signal)) return
      missing.add(signal)
      throw Error(instruction)
    },
    roots: (signal: AbortSignal) => active.get(signal)?.roots ?? [],
    markChanged(signal: AbortSignal) {
      if (active.has(signal)) pending.add(signal)
    },
    async recheck(signal: AbortSignal, refreshed: boolean) {
      const suite = active.get(signal)
      if (!suite || !pending.has(signal)) return
      if (!refreshed) await getProject().refresh(signal, suite.roots)
      signal.throwIfAborted()
      return check(signal, suite, 'recheck')
    },
    failure: (signal: AbortSignal) =>
      missing.has(signal) ? instruction : active.get(signal)?.failure,
  }
}
