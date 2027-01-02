import type TS from 'typescript'
import type { Candidate } from './candidate.ts'
import { clip } from '../../shared.ts'
import { expandAlias, referencedAlias, type Project } from './project.ts'
import { keyOf, samples } from './samples.ts'
import { callbackTrial } from './callbacks.ts'
import { correlation } from './correlation.ts'
import { tupleReview } from './tuple.ts'
import { comparisonTerms, genericComparison, nestedComparison } from './nested.ts'

const advice = 'Type review: extends checks assignability. Tuple wrapping stops distribution.'

// Look for a concrete subtype the compiler accepts in one direction only.
// This is an observation, not a project requirement. The user's intended
// relationship might be assignability, equality, or something more specific.
function example(
  p: Project,
  program: TS.Program,
  alias: TS.TypeAliasDeclaration,
  branch: TS.ConditionalTypeNode,
) {
  const { ts } = p
  const parameter = alias.typeParameters?.[0]
  if (!parameter || alias.typeParameters!.length > 2) return
  const parameterName = parameter.name.text
  const key = alias.typeParameters?.[1]
  const checker = program.getTypeChecker()
  const terms = comparisonTerms(ts, checker, branch)
  if (!terms) return
  const { left: check, right: constraint, mutual } = terms
  function inputKind(node: TS.TypeNode) {
    const indexed = ts.isIndexedAccessTypeNode(node)
    const variable = indexed ? node.objectType : node
    if (
      ts.isTypeReferenceNode(variable) &&
      ts.isIdentifier(variable.typeName) &&
      variable.typeName.text === parameterName
    )
      return indexed ? 'mapped' : 'simple'
    return undefined
  }
  const forward = inputKind(check)
  const reverse = inputKind(constraint)
  if (!!forward === !!reverse) return
  const mapped = (forward ?? reverse) === 'mapped'
  if (key) {
    const access = forward ? check : constraint
    if (
      !ts.isIndexedAccessTypeNode(access) ||
      !ts.isTypeReferenceNode(access.indexType) ||
      !ts.isIdentifier(access.indexType.typeName) ||
      access.indexType.typeName.text !== key.name.text ||
      !keyOf(ts, key, parameterName)
    )
      return
  }
  const input = (value: string) =>
    mapped ? '{ sample: ' + value + ' }' + (key ? ', "sample"' : '') : value
  const left = check.getText(alias.getSourceFile())
  const right = constraint.getText(alias.getSourceFile())
  if (mutual)
    return observation(
      p,
      alias,
      branch,
      input('any'),
      genericComparison(left, right),
      'Generic function comparison',
    )
  const target = checker.getTypeFromTypeNode(forward ? constraint : check)
  const samples = [
    checker.getUndefinedType(),
    checker.getNullType(),
    checker.getStringLiteralType('sample'),
    checker.getNumberLiteralType(1),
    checker.getTrueType(),
  ]
  const match = samples.find((t) =>
    forward
      ? checker.isTypeAssignableTo(t, target) && !checker.isTypeAssignableTo(target, t)
      : !checker.isTypeAssignableTo(t, target),
  )
  if (!match) return
  const fixed = checker.typeToString(target)
  if (fixed.length > 72 || /[\r\n]/.test(fixed)) return
  const sample = checker.typeToString(match)
  const narrow = forward ? sample : fixed
  const broad = forward ? fixed : fixed + ' | ' + sample
  return observation(
    p,
    alias,
    branch,
    input(forward ? narrow : broad),
    twoWay(left, right),
    'Two-way comparison',
    narrow + ' matches ' + broad + ', but the reverse fails. ',
  )
}

const twoWay = (left: string, right: string) =>
  '[' + left + ', ' + right + '] extends [' + right + ', ' + left + ']'

// This is a fallback when no strict subtype of a fixed target is available.
// Only an instantiated, diagnostic-free difference is shown. A tuple variant
// changes this one comparison, leaving recursive calls to the original alias.
function boundaryExample(
  p: Project,
  alias: TS.TypeAliasDeclaration,
  branch: TS.ConditionalTypeNode,
) {
  const { ts } = p
  const params = alias.typeParameters
  if (!params?.length || params.length > 4) return
  const check = branch.checkType
  const target = branch.extendsType
  const tuple = ts.isTupleTypeNode(check) && ts.isTupleTypeNode(target)
  const lhs = tuple ? check.elements[0] : check
  const rhs = tuple ? target.elements[0] : target
  if (!lhs || !rhs) return
  const index = (node: TS.TypeNode) =>
    ts.isTypeReferenceNode(node) && ts.isIdentifier(node.typeName)
      ? params.findIndex((param) => param.name.text === node.typeName.getText())
      : -1
  const mapped = ts.isIndexedAccessTypeNode(lhs)
  const x = index(mapped ? lhs.objectType : lhs)
  const y = index(rhs)
  if (x < 0 || x === y) return
  const args = params.map((param, i) =>
    param.constraint &&
    ts.isTypeOperatorNode(param.constraint) &&
    param.constraint.operator === ts.SyntaxKind.KeyOfKeyword
      ? '"sample"'
      : String(i + 1),
  )
  while (args.length > Math.max(x, y) + 1 && params[args.length - 1]?.default) args.pop()
  let comparison: string
  let label: string
  if (mapped && y >= 0) {
    args[x] = '{ sample: "sample" }'
    args[y] = 'string'
    comparison = twoWay(lhs.getText(), rhs.getText())
    label = 'Two-way comparison'
  } else if (tuple && y >= 0) {
    args[x] = 'any'
    args[y] = 'string'
    comparison = genericComparison(check.getText(), target.getText())
    label = 'Generic function comparison'
  } else if (tuple && rhs.kind === ts.SyntaxKind.NeverKeyword && !mapped) {
    args[x] = 'never'
    comparison = lhs.getText() + ' extends never'
    label = 'Unwrapped check'
  } else if (!tuple && !mapped) {
    const shape = ts.isTypeOperatorNode(target) ? target.type : target
    if (y >= 0) {
      args[x] = '"sample" | 1'
      args[y] = '"sample"'
    } else if (ts.isTupleTypeNode(shape)) args[x] = '["sample"] | []'
    else if (ts.isArrayTypeNode(shape)) args[x] = '["sample"] | 1'
    else args[x] = 'never'
    comparison = '[' + check.getText() + '] extends [' + target.getText() + ']'
    label = 'Non-distributive tuple check'
  } else return
  return observation(p, alias, branch, args.join(', '), comparison, label)
}

function observation(
  p: Project,
  alias: TS.TypeAliasDeclaration,
  branch: TS.ConditionalTypeNode,
  input: string,
  comparison: string,
  label: string,
  detail = '',
) {
  const owner = alias.getSourceFile()
  const usage = alias.name.text + '<' + input + '>'
  const alternate =
    owner.text.slice(alias.name.end, branch.checkType.getStart(owner)) +
    comparison +
    owner.text.slice(branch.extendsType.end, alias.end)
  const code = [
    'type AICodeExample = ' + usage,
    'type AICodeVariant' + alternate,
    'type AICodeCompared = AICodeVariant<' + input + '>',
  ].join('\n')
  function describe(program: TS.Program, file: string) {
    const actual = expandAlias(p.ts, program, file, 'AICodeExample')
    const compared = expandAlias(p.ts, program, file, 'AICodeCompared')
    if (actual === compared) return
    const old = owner.text.slice(branch.checkType.getStart(owner), branch.extendsType.end)
    const version = p.files.get(owner.fileName)?.version
    const candidate =
      version && owner.text.indexOf(old) === owner.text.lastIndexOf(old)
        ? { file: owner.fileName, version, old, replacement: comparison, example: clip(usage, 240) }
        : undefined
    const message =
      'Compiler example: ' +
      detail +
      usage +
      ' = ' +
      actual +
      '. ' +
      label +
      ' ' +
      comparison +
      ' yields ' +
      compared +
      '.'
    return { message, candidate }
  }
  return { owner, code, describe }
}

function observe(
  p: Project,
  signal: AbortSignal,
  comparison: ReturnType<typeof example>,
  sample: ReturnType<typeof samples>,
) {
  const owner = comparison?.owner ?? sample?.owner
  if (!owner) return
  const uses = sample?.owner === owner ? sample.uses : []
  const code = comparison?.code ?? ''
  const lines = uses.map(({ expression }, i) => 'type AICodeSample' + i + ' = ' + expression)
  using probe = p.probe([code, ...lines].join('\n'), signal, owner)
  const { service, file } = probe
  if (service.getSyntacticDiagnostics(file).length) return
  const program = service.getProgram()!
  const unit = program.getSourceFile(file)!
  const invalid = new Set<number>()
  const start = unit.statements.length - uses.length
  for (const issue of service.getSemanticDiagnostics(file)) {
    const pos = issue.start ?? 0
    if (pos <= owner.end) return
    const index = uses.findIndex((_, i) => {
      const node = unit.statements[start + i]!
      return node.pos <= pos && pos < node.end
    })
    // A bad hypothetical comparison does not invalidate independent samples.
    if (index < 0) comparison = undefined
    else invalid.add(index)
  }
  const rows = uses.flatMap(({ label, skipNever }, i) => {
    if (invalid.has(i)) return []
    if (sample?.callback) return [label]
    const value = expandAlias(p.ts, program, file, 'AICodeSample' + i)
    return skipNever && value === 'never' ? [] : [label + ' = ' + clip(value, 120)]
  })
  const label = sample?.callback
    ? sample.callback.alias.name.text + ' accepts at instantiation: '
    : 'Inferred (check against requirements): '
  let evidence = rows.length ? label + rows.join(' · ') + '. ' + sample!.note : ''
  if (rows.length && sample?.callback)
    evidence += callbackTrial(p, signal, sample.callback, rows) ?? ''
  return { comparison: comparison?.describe(program, file), evidence }
}

// A public alias can silently instantiate a defaulted generic and lose
// the ability to accept a type argument. Specialization may be intentional.
function specialization(ts: typeof TS, program: TS.Program, alias: TS.TypeAliasDeclaration) {
  if (
    alias.typeParameters ||
    !ts.isTypeReferenceNode(alias.type) ||
    alias.type.typeArguments ||
    !alias.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
  )
    return
  const checker = program.getTypeChecker()
  let target = checker.getSymbolAtLocation(alias.type.typeName)
  if (!target) return
  if (target.flags & ts.SymbolFlags.Alias) target = checker.getAliasedSymbol(target)
  if (
    target.declarations?.some(
      (d) =>
        (ts.isTypeAliasDeclaration(d) ||
          ts.isInterfaceDeclaration(d) ||
          ts.isClassDeclaration(d)) &&
        d.typeParameters?.length &&
        d.typeParameters.every((param) => param.default),
    )
  ) {
    return (
      'Type review: ' +
      alias.name.text +
      ' is not generic. It fixes ' +
      clip(target.name, 100) +
      ' at its defaults. Forward type parameters if callers should be able to customize it.'
    )
  }
  return undefined
}

/** One batch of examples and at most one in-memory callback constraint trial. */
export function typeReview(
  p: Project,
  files: ReadonlySet<string>,
  signal: AbortSignal,
  before?: TS.Program,
  verifiedExample = false,
) {
  const program = p.service.getProgram()
  if (!program) return
  const { ts } = p
  let remaining = 2048
  let conditional = false
  let boundary: string | undefined
  let compare: ReturnType<typeof example>
  let fallback: ReturnType<typeof boundaryExample>
  let sample: ReturnType<typeof samples>
  function first(node: TS.Node, depth = 0): TS.ConditionalTypeNode | undefined {
    if (--remaining < 0 || depth > 32) return
    if (ts.isConditionalTypeNode(node)) return node
    return ts.forEachChild(node, (child) => first(child, depth + 1))
  }
  for (const file of files) {
    signal.throwIfAborted()
    const source = program.getSourceFile(file)
    const prior = before?.getSourceFile(file)
    if (!source || source === prior) continue
    const original = new Set(
      prior?.statements.filter(ts.isTypeAliasDeclaration).map((node) => node.getText(prior)),
    )
    for (const alias of source.statements) {
      if (--remaining < 0) break
      if (!ts.isTypeAliasDeclaration(alias)) continue
      try {
        if (original.has(alias.getText(source))) {
          // A public alias can forward to a changed helper without changing its own text.
          if (!sample && alias.typeParameters && ts.isTypeReferenceNode(alias.type)) {
            const target = referencedAlias(ts, program.getTypeChecker(), alias.type)
            if (target?.getSourceFile() === source && !original.has(target.getText(source)))
              sample = samples(p, program, alias)
          }
          continue
        }
        sample ??= samples(p, program, alias)
        boundary ??= specialization(ts, program, alias)
        // A mapped callback can supply concrete keys that a generic helper
        // alone cannot. Prefer its public instantiation for the same review.
        const pair =
          (!compare || ts.isMappedTypeNode(alias.type)) &&
          (correlation(p, program, alias) ?? tupleReview(p, program, alias))
        if (pair) {
          compare = pair
          conditional = false
          continue
        }
        if (!compare) {
          const branch = first(alias.type)
          if (!branch) continue
          conditional = true
          if (
            alias.end - alias.pos > 4096 ||
            branch.extendsType.end - branch.checkType.getStart(source) > 96 ||
            /[\r\n]/.test(branch.checkType.getText(source) + branch.extendsType.getText(source))
          )
            continue
          const nested = nestedComparison(ts, program, alias, branch, first)
          compare = nested
            ? observation(
                p,
                alias,
                nested.branch,
                nested.input,
                nested.comparison,
                'Candidate replacing ' + nested.old + ' with',
              )
            : example(p, program, alias, branch)
          if (!compare) fallback ??= boundaryExample(p, alias, branch)
        }
        if (boundary && compare && sample) break
      } catch {
        signal.throwIfAborted()
      }
    }
    if (remaining < 0 || (boundary && compare && sample)) break
  }
  let review: string | undefined
  let candidate: Candidate | undefined
  let sampleOnly = false
  try {
    const observed = observe(p, signal, compare ?? fallback, sample)
    if (observed) {
      if (observed.comparison) {
        review = 'Type review (assignability): ' + observed.comparison.message
        candidate = observed.comparison.candidate
      }
      if (observed.evidence) {
        sampleOnly = !boundary && !observed.comparison && !sample?.callback
        review = [observed.evidence, review].filter(Boolean).join('\n')
      }
    }
  } catch {
    // Optional type exploration must not invalidate a completed edit.
    signal.throwIfAborted()
  }
  if (!review && conditional && !sample?.callback && !verifiedExample) review = advice
  const message = [boundary, review].filter(Boolean).join('\n')
  // A silent trial still consumes one review slot.
  if (!message && !compare && !fallback && !sample) return
  return { message, candidate, sampleOnly }
}
