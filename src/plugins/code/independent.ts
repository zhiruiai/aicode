import type TS from 'typescript'
import type { Project } from './project.ts'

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
export function independent(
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
  const imported = scan(actual, false)
  const dependent = imported && scan(expected, true)
  if (remaining < 0) return 'limit'
  return dependent ? 'dependent' : imported
}
