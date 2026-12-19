import type TS from 'typescript'
import { display, type Project } from './project.ts'
import { keyOf } from './samples.ts'

// Use the declared unary input, never a guess from the failing examples.
function inputType(p: Project, signature: TS.TypeNode) {
  const { ts } = p
  const checker = p.service.getProgram()!.getTypeChecker()
  const calls = checker.getTypeFromTypeNode(signature).getNonNullableType().getCallSignatures()
  if (calls.length !== 1) return
  const call = calls[0]!
  const arg = call.getDeclaration()?.parameters[0]
  if (!arg || arg.dotDotDotToken || arg.questionToken || call.parameters.length !== 1) return
  const type = checker.getTypeOfSymbolAtLocation(call.parameters[0]!, signature)
  const flags = ts.TypeFlags
  const allowed = flags.String | flags.Number | flags.Boolean | flags.BigInt | flags.ESSymbol
  return type.flags & allowed ? checker.typeToString(type) : undefined
}

function change(ts: typeof TS, alias: TS.TypeAliasDeclaration, input: string) {
  const param = alias.typeParameters![0]!
  const owner = alias.getSourceFile()
  const end = alias.getChildren(owner).find((n) => n.kind === ts.SyntaxKind.GreaterThanToken)
  if (!end || param.default) return
  const start = alias.name.getStart(owner)
  const old = owner.text.slice(start, end.end)
  if (old.length > 240 || owner.text.indexOf(old) !== owner.text.lastIndexOf(old)) return
  const bound = param.constraint
  const name = param.name.text
  let replacement: string
  if (bound && ts.isMappedTypeNode(bound)) {
    // Keep aliases, readonly modifiers and return restrictions intact.
    if (bound.nameType || !keyOf(ts, bound.typeParameter, name)) return
    const marker = bound.questionToken
    if (marker?.kind === ts.SyntaxKind.MinusToken) return
    const bracket = bound.getChildren(owner).find((n) => n.kind === ts.SyntaxKind.CloseBracketToken)
    if (!bracket) return
    const at = (marker?.getStart(owner) ?? bracket.end) - start
    const skip = marker?.kind === ts.SyntaxKind.PlusToken ? 1 : 0
    replacement = old.slice(0, at) + (marker ? '-' : '-?') + old.slice(at + skip)
  } else {
    if (bound && bound.kind !== ts.SyntaxKind.ObjectKeyword) return
    const key = name === 'K' ? 'P' : 'K'
    const required = `{ [${key} in keyof ${name}]-?: (arg: ${input}) => unknown }`
    replacement = old.slice(0, -1) + (bound ? ' & ' : ' extends ') + required + '>'
  }
  return { path: display(owner.fileName), old, new: replacement }
}

// Try one narrower parameter against the current workspace. Require TS2344
// at each previously accepted argument, never just an arbitrary diagnostic.
export function callbackTrial(
  p: Project,
  signal: AbortSignal,
  { alias, signature }: { alias: TS.TypeAliasDeclaration; signature: TS.TypeNode },
  accepted: string[],
) {
  const owner = alias.getSourceFile()
  const file = owner.fileName
  if (!p.complete || p.contracts.has(file)) return
  // The positive example must remain an interface. A pre-existing binding
  // could merge with it and change the consumers we are trying to validate.
  const checker = p.service.getProgram()!.getTypeChecker()
  const flags = p.ts.SymbolFlags.Type | p.ts.SymbolFlags.Alias
  if (checker.resolveName('AICodeInputs', alias, flags, false)) return
  const input = inputType(p, signature)
  if (!input) return
  const patch = change(p.ts, alias, input)
  if (!patch) return
  const text = owner.text.replace(patch.old, () => patch.new)
  const use = alias.name.text + '<'
  const bound = alias.typeParameters![0]!.constraint
  const callback =
    bound && p.ts.isMappedTypeNode(bound) && bound.type
      ? bound.type.getText(owner)
      : `(arg: ${input}) => 1`
  let source = `interface AICodeInputs { readonly item: ${callback} }\n`
  source += 'type AICodeValid = ' + use + 'AICodeInputs>'
  const expected = new Set<number>()
  for (const [i, arg] of accepted.entries()) {
    source += '\ntype AICodeRejected' + i + ' = ' + use
    expected.add(text.length + 1 + source.length)
    source += arg + '>'
  }
  using trial = p.probe(source, signal, undefined, { file, text, mode: 'inline' })
  // Reject a weak candidate before checking the remaining consumers.
  if (trial.service.getSyntacticDiagnostics(file).length) return
  for (const error of trial.service.getSemanticDiagnostics(file)) {
    if (error.code !== 2344 || !expected.delete(error.start ?? -1)) return
  }
  if (expected.size) return
  for (const name of p.files.keys()) {
    signal.throwIfAborted()
    if (name === file) continue
    if (
      trial.service.getSyntacticDiagnostics(name).length ||
      trial.service.getSemanticDiagnostics(name).length
    )
      return
  }
  return (
    ' In memory this rejects the listed inputs and keeps a named example and indexed consumers compiling. If intended, edit ' +
    JSON.stringify(patch)
  )
}
