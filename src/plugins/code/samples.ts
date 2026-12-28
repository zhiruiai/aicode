import type TS from 'typescript'
import { referencedAlias, type Project } from './project.ts'

// Compare assignability of ordinary values, not fresh object literals. The
// latter can fail on excess properties even without a negative constraint.
function keyCombinations(target: string, subset: boolean) {
  const shapes = { none: '', a: 'a: 1', b: 'b: "x"', both: 'a: 1; b: "x"' }
  const retained = subset ? 'keep: true; ' : ''
  const fields = Object.entries(shapes).map(
    ([label, properties]) => label + ': { ' + retained + properties + ' }',
  )
  const inputs = '{ ' + fields.join('; ') + ' }'
  // Capture the result first so even an alias named Inputs or K works.
  return (
    '[' +
    target +
    '] extends [infer Result extends object] ? ' +
    '0 extends (1 & Result) ? never : ' +
    inputs +
    ' extends infer Inputs ? ' +
    '{ [K in keyof Inputs]: Inputs[K] extends Result ? true : false } : never : never'
  )
}

export function keyOf(ts: typeof TS, key: TS.TypeParameterDeclaration, name: string) {
  const bound = key.constraint
  return (
    bound &&
    ts.isTypeOperatorNode(bound) &&
    bound.operator === ts.SyntaxKind.KeyOfKeyword &&
    ts.isTypeReferenceNode(bound.type) &&
    ts.isIdentifier(bound.type.typeName) &&
    bound.type.typeName.text === name
  )
}

function parameterRef(ts: typeof TS, checker: TS.TypeChecker) {
  return (node: TS.TypeNode, declaration: TS.TypeParameterDeclaration) =>
    ts.isTypeReferenceNode(node) &&
    !!checker.getSymbolAtLocation(node.typeName)?.declarations?.includes(declaration)
}

// Follow the indexed value through wrappers. Its call signatures reflect
// aliases and Record constraints even when the caller uses a named interface.
function callbackMap(
  ts: typeof TS,
  program: TS.Program,
  map: TS.MappedTypeNode,
  param: TS.TypeParameterDeclaration,
) {
  if (!keyOf(ts, map.typeParameter, param.name.text)) return
  const checker = program.getTypeChecker()
  const never = (node: TS.TypeNode) => checker.getTypeFromTypeNode(node).flags & ts.TypeFlags.Never
  const keys = map.nameType
  if (keys && ts.isConditionalTypeNode(keys) && (never(keys.trueType) || never(keys.falseType)))
    return
  const callable = (node: TS.TypeNode) =>
    checker.getTypeFromTypeNode(node).getNonNullableType().getCallSignatures().length > 0
  const ref = parameterRef(ts, checker)
  const slot = (node: TS.TypeNode) =>
    ts.isIndexedAccessTypeNode(node) &&
    ref(node.objectType, param) &&
    ref(node.indexType, map.typeParameter)
  // A predicate or key filter can intentionally accept mixed records. Require
  // the result to reference this guard's inference or ReturnType of its slot.
  function projects(node: TS.Node, guard: TS.TypeNode, depth = 0): boolean {
    if (depth > 8) return false
    if (ts.isTypeReferenceNode(node)) {
      const decl = checker.getSymbolAtLocation(node.typeName)?.declarations?.[0]
      if (decl && ts.isTypeParameterDeclaration(decl) && ts.isInferTypeNode(decl.parent))
        return decl.pos >= guard.pos && decl.end <= guard.end
      if (
        decl &&
        ts.isTypeAliasDeclaration(decl) &&
        decl.name.text === 'ReturnType' &&
        program.isSourceFileDefaultLibrary(decl.getSourceFile())
      )
        return !!node.typeArguments?.[0] && slot(node.typeArguments[0])
    }
    return ts.forEachChild(node, (child) => projects(child, guard, depth + 1)) ?? false
  }
  function visit(node: TS.TypeNode, depth = 0): TS.TypeNode | undefined {
    if (depth > 4) return
    if (ts.isTypeReferenceNode(node)) {
      for (const arg of node.typeArguments ?? []) {
        const found = visit(arg, depth + 1)
        if (found) return found
      }
      return
    }
    if (!ts.isConditionalTypeNode(node)) return slot(node) && callable(node) ? node : undefined
    if (
      slot(node.checkType) &&
      callable(node.extendsType) &&
      never(node.falseType) &&
      projects(node.trueType, node.extendsType)
    )
      return node.extendsType
    return undefined
  }
  return map.type && visit(map.type)
}

// A wider constraint can defer filtering to the result. Require an actual
// lookup or a key guard before treating an independent array as a list of keys.
function keyList(
  ts: typeof TS,
  checker: TS.TypeChecker,
  alias: TS.TypeAliasDeclaration,
  key: TS.Type,
) {
  const [row, list] = alias.typeParameters ?? []
  if (!row || !list) return
  const record = checker.getTypeAtLocation(row.name)
  const constrained = key.isIndexType() && key.type === record
  if (!constrained) {
    const ref = parameterRef(ts, checker)
    const indexed = (n: TS.Node): boolean => {
      if (ts.isIndexedAccessTypeNode(n) && ref(n.objectType, list)) return true
      return ts.forEachChild(n, indexed) ?? false
    }
    const lookup = (n: TS.Node): boolean => {
      if (ts.isIndexedAccessTypeNode(n) && ref(n.objectType, row) && indexed(n.indexType))
        return true
      if (
        ts.isConditionalTypeNode(n) &&
        ts.isTypeOperatorNode(n.extendsType) &&
        n.extendsType.operator === ts.SyntaxKind.KeyOfKeyword &&
        ref(n.extendsType.type, row) &&
        indexed(n.checkType)
      )
        return true
      return ts.forEachChild(n, lookup) ?? false
    }
    if (!lookup(alias.type)) return
  }
  const numeric = constrained || checker.isTypeAssignableTo(checker.getNumberLiteralType(2), key)
  const strings = constrained || checker.isTypeAssignableTo(checker.getStringLiteralType('a'), key)
  const first = numeric ? '2' : '"b"'
  const second = strings ? '"a"' : '3'
  const missing = strings ? '["missing"]' : '[4]'
  // Leave one field unselected: Row[keyof Row] otherwise looks correct on arrays.
  const shape = `{ ${first}: "x"; ${second}?: 1; z: true }, `
  const tuple = `[${first}, ${second}, ${first}]`
  return {
    inputs: [`readonly ${tuple}`, tuple, `(${first} | ${second})[]`, missing].map(
      (keys) => shape + keys,
    ),
    note: `Also tried ${missing}. Only accepted instantiations are shown. A never result still instantiates.`,
  }
}

// Choose concrete inputs from the declaration, never from task text. There is
// no assumed "right" output. The caller omits inputs rejected by the compiler.
export function samples(p: Project, program: TS.Program, alias: TS.TypeAliasDeclaration) {
  const { ts } = p
  const params = alias.typeParameters
  if (
    !params?.length ||
    alias.end - alias.pos > 4096 ||
    alias.name.text.length > 64 ||
    !alias.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
  )
    return
  const owner = alias.getSourceFile()
  const group = (
    inputs: string[],
    note: string,
    mode: 'infer' | 'keys' | TS.TypeNode = 'infer',
  ) => ({
    owner,
    note,
    callback: typeof mode === 'object' ? { alias, signature: mode } : undefined,
    uses: inputs.map((arg, i) => {
      const label = alias.name.text + '<' + arg + '>'
      return mode === 'keys'
        ? {
            label: 'Assignable to ' + label,
            expression: keyCombinations(label, i === 0),
            skipNever: true,
          }
        : { label: typeof mode === 'object' ? arg : label, expression: label }
    }),
  })

  const checker = program.getTypeChecker()
  const [left, right] = params.slice(0, 2).map(({ constraint }) => {
    const type = constraint && checker.getTypeFromTypeNode(constraint)
    return type && checker.isArrayType(type) ? type.getNumberIndexType() : undefined
  })
  // Only accepted instantiations reach the review.
  if (
    left &&
    checker.isTupleType(left) &&
    left.getProperty('1') &&
    !left.getProperty('2') &&
    params.slice(1).every((p) => p.default)
  )
    return group(
      ['[]', '[["a", 1], [2, true], ["a", 3]]', 'readonly [readonly ["a", 1], readonly ["a", 3]]'],
      'Check repeated entries and mutability. Intersections can differ from flat objects under exact equality.',
    )

  const projection =
    ts.isConditionalTypeNode(alias.type) && ts.isMappedTypeNode(alias.type.trueType)
      ? alias.type.trueType
      : alias.type
  const body = ts.isIndexedAccessTypeNode(projection) ? projection.objectType : projection
  if (ts.isMappedTypeNode(body) && params.length === 1 && body.type) {
    const signature = callbackMap(ts, program, body, params[0]!)
    if (signature)
      return group(
        [
          '{ item: 0 }',
          '{ item?: (x: unknown) => never }',
          '{ item: (x: 0) => never }',
          '{ item: (x: unknown, y: unknown) => never }',
        ],
        'A never result still instantiates.',
        signature,
      )
    const kind = primitiveCases(p, program, body.type)
    if (!kind) return
    // A naked conditional can lose never or split any into both branches.
    const inputs = [...new Set([...kind.values, 'never', 'any'])].map(
      (value) => '{ item: ' + value + ' }',
    )
    inputs.push('{}')
    return group(inputs, kind.note)
  }

  if (params.length < 2 || params.slice(2).some((param) => !param.default)) return
  const key = params[1]!
  if (keyOf(ts, key, params[0]!.name.text)) {
    const args = ['{ readonly keep: boolean; a?: number; b: string }, "a" | "b"']
    if (key.default) args.push('{ a?: number; b: string }')
    return group(
      args,
      'Values: a=1, b="x", keep=true when present. Optional properties can still be supplied unless their values are forbidden.',
      'keys',
    )
  }

  const selection = right && keyList(ts, checker, alias, right)
  if (selection) return group(selection.inputs, selection.note)

  // A list and an independent element type. Include both mutability modes
  // even if the declaration accepts only one of them.
  if (!!left === !!right) return
  const pair = (list: string, element: string) =>
    left ? list + ', ' + element : element + ', ' + list
  const bound = (left ? key : params[0]!).constraint
  if (bound && checker.getTypeFromTypeNode(bound).flags & ts.TypeFlags.Number) {
    const list = '[[1], [2, [3]]]'
    const inputs = ['0', '1', '2'].map((n) => pair(list, n))
    inputs.push(pair('readonly [never, 1 | 2, readonly [3]]', '1'), pair('[1, 2]', '1'))
    if (left && key.default) inputs.push(list)
    return group(inputs, 'A naked conditional distributes over unions and drops never.')
  }
  return group(
    [
      pair('[1, 2]', '2'),
      pair('readonly [1, 2]', '2'),
      pair('["x", "x" | true]', '"x" | true'),
      pair('[never]', 'never'),
    ],
    'A naked conditional distributes over unions and drops never. Use readonly tuple patterns for readonly inputs.',
  )
}

function primitiveCases(p: Project, program: TS.Program, value: TS.TypeNode) {
  const { ts } = p
  const primitives = new Set<number>()
  function visit(node: TS.Node) {
    primitives.add(node.kind)
    ts.forEachChild(node, visit)
  }
  // A mapper can delegate either the whole value or its guard. Follow one
  // indexed alias, using only its decision, never its result literals.
  function helper(term: TS.TypeNode) {
    if (!ts.isTypeReferenceNode(term)) return
    const alias = referencedAlias(ts, program.getTypeChecker(), term)
    if (
      alias &&
      alias.end - alias.pos <= 4096 &&
      p.files.has(alias.getSourceFile().fileName) &&
      ts.isConditionalTypeNode(alias.type)
    ) {
      visit(alias.type.checkType)
      visit(alias.type.extendsType)
      visit(term)
    }
  }
  if (ts.isConditionalTypeNode(value)) {
    for (const term of [value.checkType, value.extendsType]) {
      visit(term)
      helper(term)
    }
  } else helper(value)
  const has = (kind: TS.SyntaxKind) => primitives.has(kind)
  if (has(ts.SyntaxKind.VoidKeyword) || has(ts.SyntaxKind.UndefinedKeyword))
    return {
      values: ['void', 'undefined', 'void | number'],
      note: 'undefined extends void is true, even in tuple wrappers. For exact identity use a generic function comparison.',
    }
  if (has(ts.SyntaxKind.NeverKeyword) || has(ts.SyntaxKind.NullKeyword))
    return {
      values: ['never', 'null', 'null | number'],
      note: 'Check bottom types and mixed unions separately.',
    }
  const type = has(ts.SyntaxKind.StringKeyword)
    ? 'string'
    : has(ts.SyntaxKind.NumberKeyword)
      ? 'number'
      : undefined
  if (type)
    return {
      values: [type, type === 'string' ? '"x"' : '1', type + ' | null'],
      note: 'Check literal subtypes separately from the primitive.',
    }
  return undefined
}
