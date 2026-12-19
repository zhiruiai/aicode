import type TS from 'typescript'
import { referencedAlias, type Project } from './project.ts'

// The checker handles callback aliases and callable objects. The probe still
// needs a real spelling for the parameter type in the mapped alias's file.
export function mappedCallback(p: Project, checker: TS.TypeChecker, map: TS.MappedTypeNode) {
  const { ts } = p
  function unwrap(node?: TS.TypeNode) {
    while (node && ts.isParenthesizedTypeNode(node)) node = node.type
    return node
  }
  const value = unwrap(map.type)
  const keys = map.typeParameter.constraint
  if (
    !value ||
    !keys ||
    !ts.isTypeOperatorNode(keys) ||
    keys.operator !== ts.SyntaxKind.KeyOfKeyword ||
    map.nameType ||
    !(ts.isFunctionTypeNode(value) || ts.isTypeReferenceNode(value) || ts.isTypeLiteralNode(value))
  )
    return
  const callback = checker.getTypeFromTypeNode(value)
  if (callback.isUnionOrIntersection()) return
  const calls = callback.getCallSignatures()
  const call = calls[0]
  const declaration = call?.getDeclaration()
  if (
    calls.length !== 1 ||
    !call ||
    !declaration ||
    !(ts.isFunctionTypeNode(declaration) || ts.isCallSignatureDeclaration(declaration)) ||
    declaration.typeParameters ||
    declaration.parameters.length !== 1 ||
    declaration.end - declaration.pos > 4096 ||
    !p.files.has(declaration.getSourceFile().fileName)
  )
    return
  const parameter = declaration.parameters[0]!
  if (parameter.dotDotDotToken || !call.parameters[0]) return
  const actual = checker.getTypeOfSymbolAtLocation(call.parameters[0], value).getNonNullableType()
  const declared = unwrap(parameter.type)
  const owner = map.getSourceFile()
  // For Callback<T> = (x: T) => void, use the actual argument, never a
  // similarly named private type imported by another module.
  const args = ts.isTypeReferenceNode(value) ? (value.typeArguments ?? []) : []
  for (const node of [declared, ...args.slice(0, 4)]) {
    const ref = unwrap(node)
    if (!ref || !ts.isTypeReferenceNode(ref) || ref.getSourceFile() !== owner) continue
    if (node !== declared && checker.getTypeFromTypeNode(ref) !== actual) continue
    const target = referencedAlias(ts, checker, ref)
    if (!target || !p.files.has(target.getSourceFile().fileName)) continue
    let root = ref.typeName
    const parts: string[] = []
    while (ts.isQualifiedName(root)) {
      parts.push(root.right.text)
      root = root.left
    }
    parts.push(root.text)
    const flags = ts.SymbolFlags.Type | ts.SymbolFlags.Namespace
    if (checker.resolveName(root.text, owner, flags, false) !== checker.getSymbolAtLocation(root))
      continue
    const supplied = unwrap(ref.typeArguments?.[0])
    // A distributed helper can become a plain union, losing its alias
    // arguments. The caller still checks strict widening on a concrete key.
    const inspectParameter =
      !supplied ||
      (ts.isTypeOperatorNode(supplied) && supplied.operator === ts.SyntaxKind.KeyOfKeyword) ||
      actual.isUnion() ||
      actual.aliasTypeArguments?.[0] === checker.getTypeFromTypeNode(keys)
    return { target, name: parts.reverse().join('.'), inspectParameter }
  }
  return undefined
}
