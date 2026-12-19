import type TS from 'typescript'
import type { Project } from './project.ts'

// Look through the compiler's Array/ReadonlyArray types, not arbitrary
// containers whose type arguments may have completely different meanings.
function arrayItem(ts: typeof TS, checker: TS.TypeChecker, node: TS.TypeNode) {
  if (!checker.isArrayType(checker.getTypeFromTypeNode(node))) return
  if (ts.isTypeOperatorNode(node)) node = node.type
  if (ts.isArrayTypeNode(node)) return node.elementType
  if (ts.isTypeReferenceNode(node)) return node.typeArguments?.[0]
  return undefined
}

// Construct one homomorphic map from an actual element projection. Only
// replace references bound to this callback, never same-spelled properties.
function variant(ts: typeof TS, program: TS.Program, fn: TS.FunctionTypeNode) {
  const checker = program.getTypeChecker()
  const param = fn.typeParameters?.[0]
  const arg = fn.parameters[0]
  const input = arg?.type
  if (!param?.constraint || !input || arg.dotDotDotToken || arg.questionToken) return
  const ref = (n: TS.Node) =>
    ts.isTypeReferenceNode(n) &&
    checker.getSymbolAtLocation(n.typeName)?.declarations?.includes(param)
  const element = !ref(input)
  if (element) {
    const item = arrayItem(ts, checker, input)
    if (!item || !ref(item)) return
  }
  const array = element ? input : param.constraint
  const collection = checker.getTypeFromTypeNode(array)
  if (!checker.isArrayType(collection)) return
  const readonly = !collection.getProperty('push')
  const unwrap = (node: TS.TypeNode, wrapper: string) =>
    ts.isTypeReferenceNode(node) &&
    ts.isIdentifier(node.typeName) &&
    node.typeName.text === wrapper &&
    checker
      .getSymbolAtLocation(node.typeName)
      ?.declarations?.some((d) => program.isSourceFileDefaultLibrary(d.getSourceFile()))
      ? (node.typeArguments?.[0] ?? node)
      : node
  const result = fn.type
  const body = unwrap(result, 'Promise')
  const inner = unwrap(body, 'Readonly')
  const map = ts.isMappedTypeNode(inner) ? inner : undefined
  if (map && (element || map.nameType || map.questionToken)) return
  const value = map?.type ?? arrayItem(ts, checker, inner)
  if (!value || value.end - value.pos > 140) return
  const name = param.name.text
  const key =
    map?.typeParameter.name.text ??
    ['K', 'P', 'I'].find((k) => !new RegExp('\\b' + k + '\\b').test(fn.getText()))
  if (!key) return
  const terms: TS.Node[] = []
  function find(n: TS.Node) {
    if (
      element
        ? ref(n)
        : ts.isIndexedAccessTypeNode(n) &&
          ref(n.objectType) &&
          n.indexType.kind === ts.SyntaxKind.NumberKeyword
    )
      terms.push(n)
    else ts.forEachChild(n, find)
  }
  find(value)
  if (!terms.length) return
  const source = fn.getSourceFile().text
  const start = value.getStart()
  let item = value.getText()
  for (const term of terms.reverse()) {
    item = item.slice(0, term.getStart() - start) + `${name}[${key}]` + item.slice(term.end - start)
  }
  // Preserve existing mapped keys, modifiers and wrappers verbatim.
  let patch: string
  if (map) patch = source.slice(body.getStart(), start) + item + source.slice(value.end, body.end)
  else {
    const modifier = checker.getTypeFromTypeNode(body).getProperty('push')
      ? '-readonly'
      : 'readonly'
    patch = `{ ${modifier} [${key} in keyof ${name}]: ${item} }`
  }
  const parameters = element
    ? `<${name} extends ${readonly ? 'readonly ' : ''}(${param.constraint.getText()})[]>(items: ${name}) => `
    : source.slice(fn.getStart(), result.getStart())
  const replacement =
    parameters +
    source.slice(result.getStart(), body.getStart()) +
    patch +
    source.slice(body.end, result.end)
  if (replacement.length > 400 || /\/\*|\/\//.test(replacement)) return
  return { readonly, replacement, suggest: element ? replacement : patch }
}

export function tupleReview(p: Project, program: TS.Program, alias: TS.TypeAliasDeclaration) {
  const { ts } = p
  const fn = alias.type
  if (
    alias.typeParameters ||
    !ts.isFunctionTypeNode(fn) ||
    fn.typeParameters?.length !== 1 ||
    fn.parameters.length !== 1 ||
    alias.end - alias.pos > 2048 ||
    alias.name.text.length > 64 ||
    !alias.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
  )
    return
  const change = variant(ts, program, fn)
  if (!change) return
  const name = alias.name.text
  const inputs = ['[L]', '[R]', '[L,R]', '[]', '(L|R)[]']
  const cases = change.readonly
    ? [...inputs.map((v) => 'readonly ' + v), ...inputs.slice(2)]
    : inputs
  const calls = ['AICodeCurrent', 'AICodeMapped'].flatMap((f) =>
    cases.map((_, i) => `${f}(AICodeRows[${i}])`),
  )
  const code = [
    `type AICodeRow = Parameters<${name}>[0][number]`,
    'type AICodeSlot<V,S,N> = string extends V ? S : number extends V ? N : V',
    'type AICodeItem<S,N> = AICodeRow extends object ? { [P in keyof AICodeRow]: AICodeSlot<AICodeRow[P],S,N> } : AICodeSlot<AICodeRow,S,N>',
    `type AICodeRowsOf<L,R> = [${cases.join(',')}]`,
    'declare const AICodeRows: AICodeRowsOf<AICodeItem<"a",1>,AICodeItem<"b",2>>',
    `declare const AICodeCurrent: ${name}`,
    `declare const AICodeMapped: ${change.replacement}`,
    `const AICodeCalls = [${calls.join(',')}]`,
  ].join('\n')
  const describe = (trial: TS.Program, file: string) => {
    const result = trial
      .getSourceFile(file)
      ?.statements.findLast(
        (s) =>
          ts.isVariableStatement(s) &&
          s.declarationList.declarations[0]?.name.getText() === 'AICodeCalls',
      )
    if (!result || !ts.isVariableStatement(result)) return
    const init = result.declarationList.declarations[0]?.initializer
    if (!init || !ts.isArrayLiteralExpression(init)) return
    const checker = trial.getTypeChecker()
    const types = init.elements.map((v) => checker.getAwaitedType(checker.getTypeAtLocation(v)))
    if (
      !types.every((t): t is TS.Type => !!t && (checker.isTupleType(t) || checker.isArrayType(t)))
    )
      return
    const [left, right, pair] = types
    const a = left?.getNumberIndexType()
    const b = right?.getNumberIndexType()
    const assign = (x: TS.Type, y: TS.Type) => checker.isTypeAssignableTo(x, y)
    if (!a || !b || !pair || assign(a, b) || assign(b, a)) return
    const slot = (t: TS.Type, n: string) => {
      const property = t.getProperty(n)
      return property && checker.getTypeOfSymbolAtLocation(property, result)
    }
    const same = (x: TS.Type | undefined, y: TS.Type) => !!x && assign(x, y) && assign(y, x)
    const exact = (t: TS.Type) =>
      same(slot(t, 'length'), checker.getNumberLiteralType(2)) &&
      same(slot(t, '0'), a) &&
      same(slot(t, '1'), b)
    const wide = slot(pair, '0') ?? pair.getNumberIndexType()
    if (!wide || !assign(a, wide) || !assign(b, wide)) return
    // Each set of pair, empty and ordinary-array calls must retain the
    // singleton projections and leave ordinary array results equivalent.
    const mapped = types.slice(cases.length)
    for (let i = 2; i < mapped.length; i += 3)
      if (
        !exact(mapped[i]!) ||
        !same(slot(mapped[i + 1]!, 'length'), checker.getNumberLiteralType(0)) ||
        !same(mapped[i + 2], types[i + 2]!)
      )
        return
    const loss = checker.isArrayType(pair)
      ? 'two-item tuple result length is number'
      : 'two-item tuple positions merge'
    const modes = change.readonly ? 'readonly and mutable' : 'mutable'
    const message =
      `${name}: ${loss}. Slot 0 accepts the second item’s result. For positional results try ${change.suggest}. ` +
      `In memory this preserves distinct slots and empty ${modes} tuples, with equivalent results for the sample arrays.`
    return { message, candidate: undefined }
  }
  return { owner: alias.getSourceFile(), code, describe }
}
