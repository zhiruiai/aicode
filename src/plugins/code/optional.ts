import type TS from 'typescript'
import type { Candidate } from './candidate.ts'
import { referencedAlias, type Project } from './project.ts'

// Explore a narrower optional group only when the consumer supplied both
// a positive assignment and an unexpectedly accepted negative of the same type.
export function optionalGroup(
  p: Project,
  program: TS.Program,
  unit: TS.SourceFile,
  issues: readonly TS.Diagnostic[],
): Candidate | undefined {
  if (!issues.length || !issues.every((d) => d.code === 2578)) return
  const { ts } = p
  const pos = issues[0]!.start
  if (pos === undefined) return
  const examples = unit.statements.filter(ts.isVariableStatement)
  const negative = examples.find((s) => s.pos <= pos && pos < s.getStart(unit))
  if (!negative || negative.declarationList.declarations.length !== 1) return
  const item = negative.declarationList.declarations[0]!
  if (!item.type || !item.initializer) return
  const checker = program.getTypeChecker()
  const expected = checker.getTypeFromTypeNode(item.type)
  const paired = examples.some(
    (s) =>
      s !== negative &&
      !s.getFullText(unit).includes('@ts-') &&
      s.declarationList.declarations.some(
        (v) => v.initializer && v.type && checker.getTypeFromTypeNode(v.type) === expected,
      ),
  )
  if (!paired) return
  // Follow only transparent, local aliases of an imported declaration.
  let type: TS.TypeNode = item.type
  for (let depth = 0; depth < 5 && ts.isTypeReferenceNode(type); depth++) {
    const alias = referencedAlias(ts, checker, type)
    if (!alias) return
    const file = alias.getSourceFile()
    if (file === unit) {
      type = alias.type
      continue
    }
    const version = p.files.get(file.fileName)?.version
    if (!version || p.contracts.has(file.fileName) || alias.end - alias.pos > 4096) return
    const groups: TS.TypeReferenceNode[] = []
    function visit(node: TS.Node) {
      if (
        ts.isTypeReferenceNode(node) &&
        ts.isIntersectionTypeNode(node.parent) &&
        ts.isIdentifier(node.typeName) &&
        node.typeName.text === 'Partial' &&
        node.typeArguments?.length === 1 &&
        checker
          .getSymbolAtLocation(node.typeName)
          ?.declarations?.some((d) => program.isSourceFileDefaultLibrary(d.getSourceFile()))
      )
        groups.push(node)
      ts.forEachChild(node, visit)
    }
    visit(alias.type)
    if (groups.length !== 1) return
    const group = groups[0]!
    const old = group.getText(file)
    if (old.length > 200 || file.text.indexOf(old) !== file.text.lastIndexOf(old)) return
    const keys = group.typeArguments![0]!.getText(file)
    return {
      file: file.fileName,
      version,
      old,
      replacement: '{ [P in keyof (' + keys + ')]?: never }',
      example: item.type.getText(unit),
    }
  }
  return undefined
}
