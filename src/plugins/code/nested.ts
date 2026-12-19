import type TS from 'typescript'
import { referencedAlias } from './project.ts'

export function genericComparison(left: string, right: string) {
  let variable = 'X'
  while (left.includes(variable) || right.includes(variable)) variable += '$'
  const test = (term: string) =>
    '(<' + variable + '>()=>' + variable + ' extends ' + term + ' ? 1 : 2)'
  return test(left) + ' extends ' + test(right)
}

// Recognize both a swapped pair and sequential checks in opposite directions.
// Tuple wrapping stops distribution but does not distinguish any from ordinary types.
function directTerms(ts: typeof TS, branch: TS.ConditionalTypeNode) {
  const { checkType: check, extendsType: target, trueType } = branch
  let left = check,
    right = target
  let mutual = false
  if (ts.isTupleTypeNode(check) && ts.isTupleTypeNode(target)) {
    if (!check.elements[0] || !target.elements[0]) return
    left = check.elements[0]
    right = target.elements[0]
    mutual =
      check.elements.length === 2 &&
      target.elements.length === 2 &&
      check.elements[1]!.getText() === right.getText() &&
      target.elements[1]!.getText() === left.getText()
    if (!mutual && (check.elements.length !== 1 || target.elements.length !== 1)) return
  }
  const reverse =
    ts.isConditionalTypeNode(trueType) &&
    trueType.checkType.getText() === target.getText() &&
    trueType.extendsType.getText() === check.getText()
  return { left, right, mutual: mutual || reverse, reverse }
}

export function comparisonTerms(
  ts: typeof TS,
  checker: TS.TypeChecker,
  branch: TS.ConditionalTypeNode,
) {
  const check = branch.checkType
  if (
    !ts.isTypeReferenceNode(check) ||
    check.typeArguments?.length !== 2 ||
    branch.extendsType.getText() !== 'true'
  )
    return directTerms(ts, branch)

  // A boolean helper can ignore an argument or test a different property.
  // Follow only a comparison of its two parameters, in their actual order.
  const helper = referencedAlias(ts, checker, check)
  if (
    !helper ||
    helper.typeParameters?.length !== 2 ||
    helper.end - helper.pos > 4096 ||
    !ts.isConditionalTypeNode(helper.type)
  )
    return
  const terms = directTerms(ts, helper.type)
  if (!terms || helper.type.falseType.getText() !== 'false') return
  const yes = helper.type.trueType
  if (terms.reverse && ts.isConditionalTypeNode(yes)) {
    if (yes.trueType.getText() !== 'true' || yes.falseType.getText() !== 'false') return
  } else if (yes.getText() !== 'true') return
  const parameters = helper.typeParameters.map((param) => param.name.text)
  const left = parameters.indexOf(terms.left.getText())
  const right = parameters.indexOf(terms.right.getText())
  if (left < 0 || right < 0 || left === right) return
  return {
    left: check.typeArguments[left]!,
    right: check.typeArguments[right]!,
    mutual: terms.mutual,
  }
}

// Keep the outer tuple inference intact. Compare only the decision that
// consumes the inferred head, so the example exercises its actual caller.
export function nestedComparison(
  ts: typeof TS,
  program: TS.Program,
  alias: TS.TypeAliasDeclaration,
  outer: TS.ConditionalTypeNode,
  first: (node: TS.Node) => TS.ConditionalTypeNode | undefined,
) {
  const params = alias.typeParameters
  if (!params || params.length < 2 || params.length > 4) return
  const shape = ts.isTypeOperatorNode(outer.extendsType)
    ? outer.extendsType.type
    : outer.extendsType
  if (!ts.isTupleTypeNode(shape)) return
  const firstItem = shape.elements[0]
  if (!firstItem) return
  const head = ts.isNamedTupleMember(firstItem) ? firstItem.type : firstItem
  if (!ts.isInferTypeNode(head)) return
  const inner = first(outer.trueType)
  if (!inner || inner.extendsType.end - inner.checkType.getStart() > 96) return
  const checker = program.getTypeChecker()
  function same(node: TS.TypeNode, param: TS.TypeParameterDeclaration) {
    return (
      ts.isTypeReferenceNode(node) &&
      checker.getSymbolAtLocation(node.typeName) === checker.getSymbolAtLocation(param.name)
    )
  }
  const list = params.findIndex((param) => same(outer.checkType, param))
  if (list < 0) return
  const check = inner.checkType
  const target = inner.extendsType
  const terms = comparisonTerms(ts, checker, inner)
  if (!terms) return
  const { left, right, mutual } = terms
  const reverse = same(right, head.typeParameter)
  if (!reverse && !same(left, head.typeParameter)) return
  const key = params.findIndex((param) => same(reverse ? left : right, param))
  if (key < 0 || key === list) return

  const bound = (i: number) =>
    checker.getBaseConstraintOfType(checker.getTypeAtLocation(params[i]!.name))
  const array = bound(list)
  const item = head.typeParameter.constraint
    ? checker.getTypeFromTypeNode(head.typeParameter.constraint)
    : array && checker.getIndexTypeOfType(array, ts.IndexKind.Number)
  const match = bound(key)
  const choices = [
    [checker.getStringLiteralType('sample'), checker.getStringType()],
    [checker.getNumberLiteralType(1), checker.getNumberType()],
    [checker.getTrueType(), checker.getBooleanType()],
  ] as const
  for (const [literal, base] of choices) {
    const element = mutual ? checker.getAnyType() : reverse ? base : literal
    const search = reverse && !mutual ? literal : base
    if (
      (item && !checker.isTypeAssignableTo(element, item)) ||
      (match && !checker.isTypeAssignableTo(search, match))
    )
      continue
    const args: string[] = params.map((param) =>
      param.constraint && ts.isArrayTypeNode(param.constraint) ? '[]' : 'never',
    )
    while (args.length > Math.max(list, key) + 1 && params[args.length - 1]?.default) args.pop()
    args[list] = '[' + checker.typeToString(element) + ']'
    args[key] = checker.typeToString(search)
    const old = inner.getSourceFile().text.slice(check.getStart(), target.end)
    if (/[\r\n]/.test(old)) return
    return {
      branch: inner,
      input: args.join(', '),
      comparison: genericComparison(left.getText(), right.getText()),
      old,
    }
  }
  return undefined
}
