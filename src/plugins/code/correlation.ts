import type TS from 'typescript'
import { display, type Project } from './project.ts'
import { mappedCallback } from './mapped-callback.ts'
import type { Candidate } from './candidate.ts'

// Avoid spending a probe on equivalent value types. A wider callback can
// still differ by key alone, so keep the first two keys in that case.
function selectKeys(
  checker: TS.TypeChecker,
  key: TS.TypeParameterDeclaration,
  table: TS.Type,
  inspectParameter: boolean,
) {
  const keys = checker.getTypeFromTypeNode(key.constraint!)
  if (!keys.isUnion() || keys.types.length > 64 || !keys.types.every((k) => k.isStringLiteral()))
    return
  let first: { name: string; type: TS.Type } | undefined
  let fallback: string | undefined
  for (const value of keys.types.slice(0, 6)) {
    const name = JSON.stringify(value.value)
    const field = table.getProperty(value.value)
    if (!field || name.length > 48) continue
    const type = checker.getTypeOfSymbolAtLocation(field, key)
    if (!first) first = { name, type }
    else if (
      !checker.isTypeAssignableTo(first.type, type) ||
      !checker.isTypeAssignableTo(type, first.type)
    )
      return [first.name, name] as const
    else fallback ??= name
  }
  return inspectParameter && first && fallback ? ([first.name, fallback] as const) : undefined
}

// Keep proposed edits small, unambiguous and inside a single type literal.
// The assertion is compiled in a private overlay before showing the hunk.
function distributed(
  p: Project,
  alias: TS.TypeAliasDeclaration,
  key: string,
  example: string,
  proof: { together: string; separate: string; empty: string },
): Candidate | undefined {
  const source = alias.getSourceFile()
  const file = source.fileName
  const version = p.files.get(file)?.version
  if (
    !version ||
    p.contracts.has(file) ||
    !p.ts.isTypeLiteralNode(alias.type) ||
    !alias.modifiers?.some((m) => m.kind === p.ts.SyntaxKind.ExportKeyword)
  )
    return
  const old = alias.type.getText(source)
  if (
    old.length > 240 ||
    !/^[\p{L}\p{N}_$;,:.{}[\]?\s]+$/u.test(old) ||
    source.text.indexOf(old) !== source.text.lastIndexOf(old)
  )
    return
  const witness = [
    `import type {${alias.name.text} as Subject} from ${JSON.stringify('./' + display(file))}`,
    `type Pair = AICodeExpect<AICodeEqual<${proof.together}, ${proof.separate}>>`,
    `type Empty = AICodeExpect<AICodeEqual<${proof.empty}, never>>`,
  ].join('\n')
  return {
    file,
    version,
    old,
    replacement: `${key} extends unknown ? ${old} : never`,
    example,
    witness,
  }
}

// Per-key consumers can all type-check even when the same generic accepts
// mismatched combinations of keys and values for a union of keys.
export function correlation(p: Project, program: TS.Program, exported: TS.TypeAliasDeclaration) {
  const { ts } = p
  const map = ts.isMappedTypeNode(exported.type) ? exported.type : undefined
  if (
    (map && exported.typeParameters) ||
    exported.end - exported.pos > 4096 ||
    exported.name.text.length > 64 ||
    !exported.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
  )
    return
  const checker = program.getTypeChecker()
  let alias = exported
  let name = exported.name.text
  let inspectParameter = false
  if (map) {
    const found = mappedCallback(p, checker, map)
    if (!found) return
    alias = found.target
    name = found.name
    inspectParameter = found.inspectParameter
  }
  const params = alias.typeParameters
  if (!params || params.length > (map ? 1 : 2)) return
  const key = params.at(-1)
  const record = params.length === 2 ? params[0] : undefined
  const domain = (bound?: TS.TypeNode) =>
    bound && ts.isTypeOperatorNode(bound) && bound.operator === ts.SyntaxKind.KeyOfKeyword
      ? checker.getTypeFromTypeNode(bound.type)
      : undefined
  const table = domain(key?.constraint)
  const body = ts.isConditionalTypeNode(alias.type) ? alias.type.trueType : alias.type
  if (
    !key ||
    !table ||
    (record && checker.getTypeAtLocation(record.name) !== table) ||
    alias.end - alias.pos > 4096 ||
    name.length > 64 ||
    key.name.text.length > 64 ||
    alias.name.text.length > 64 ||
    (map && domain(map.typeParameter.constraint) !== table) ||
    !ts.isTypeLiteralNode(body) ||
    (map && body !== alias.type && !inspectParameter)
  )
    return
  const param = key.name.text
  const isKey = (node: TS.TypeNode) =>
    ts.isTypeReferenceNode(node) &&
    checker.getSymbolAtLocation(node.typeName)?.declarations?.includes(key)
  const fields = body.members.filter(ts.isPropertySignature)
  if (
    !fields.some((f) => f.type && isKey(f.type)) ||
    !fields.some(
      (f) =>
        f.type &&
        ts.isIndexedAccessTypeNode(f.type) &&
        isKey(f.type.indexType) &&
        checker.getTypeFromTypeNode(f.type.objectType) === table,
    )
  )
    return

  // An open record needs a concrete example with distinguishable values.
  // Invalid instantiations are discarded by the same probe as fixed tables.
  const pair = record
    ? (['"a"', '"b"'] as const)
    : selectKeys(checker, key, table, inspectParameter)
  if (!pair) return
  const [a, b] = pair
  const prefix = record ? '{ a: 1; b: "x" }, ' : ''
  function instances(subject: string) {
    const use = (keys: string) => `${subject}<${prefix}${keys}>`
    const member = use(a)
    return {
      member,
      together: use(`${a} | ${b}`),
      separate: `${member} | ${use(b)}`,
      empty: use('never'),
    }
  }
  const { together, separate, empty: neverCase, member } = instances(name)
  const handler = `${exported.name.text}[${a}]`
  const extra = inspectParameter ? `, ${handler}, ${member}` : ''
  const code = `type AICodePair = [${together}, ${separate}, ${neverCase}${extra}]`
  function describe(trial: TS.Program, file: string) {
    const example = trial
      .getSourceFile(file)
      ?.statements.find(
        (s): s is TS.TypeAliasDeclaration =>
          ts.isTypeAliasDeclaration(s) && s.name.text === 'AICodePair',
      )
    if (!example || !ts.isTupleTypeNode(example.type)) return
    const types = trial.getTypeChecker()
    const [wide, split, empty, fn, single] = example.type.elements.map((node) =>
      types.getTypeFromTypeNode(node),
    )
    const wider = (broad: TS.Type, narrow: TS.Type) =>
      !(narrow.flags & ts.TypeFlags.Never) &&
      types.isTypeAssignableTo(narrow, broad) &&
      !types.isTypeAssignableTo(broad, narrow)
    const findings: string[] = []
    let candidate: Candidate | undefined
    if (wide && split && empty && wider(wide, split)) {
      candidate = distributed(p, alias, param, together, instances('Subject'))
      const origin = JSON.stringify(display(alias.getSourceFile().fileName))
      const gap = empty.flags & ts.TypeFlags.Never ? '' : `${neverCase} is not never. `
      findings.push(
        `${together} is wider than ${separate}. ${gap}` +
          `If keys and values must stay paired, distribute the body of ${alias.name.text} in ${origin} with ${param} extends unknown ? … : never.`,
      )
    }
    const arg = fn?.getNonNullableType().getCallSignatures()[0]?.parameters[0]
    if (map && arg && single && wider(types.getTypeOfSymbolAtLocation(arg, example), single))
      findings.push(
        `${handler} takes a parameter wider than ${member}. For a key-specific callback use ${name}<${map.typeParameter.name.text}>.`,
      )
    if (!findings.length) return
    return { message: findings.join(' '), candidate }
  }
  return { owner: exported.getSourceFile(), code, describe }
}
