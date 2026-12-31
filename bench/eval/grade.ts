import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import ts from 'typescript'
import type { Task } from './cases.ts'

// No generated code runs. Only fixture files and this library are visible to the compiler.
export const codeLib = 'es5'
const library = 'lib.' + codeLib + '.d.ts'
const lib = await readFile(join(dirname(ts.getDefaultLibFilePath({})), library), 'utf8')
export const taskPrompt = (task: Task) =>
  task.prompt +
  ' Edit only existing files. TypeScript strict mode, ' +
  codeLib.toUpperCase() +
  ' standard library only. No external dependencies.'
const checks = `
type Check<T extends true> = T
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends
                   (<T>() => T extends B ? 1 : 2) ? true : false
`

// Compare syntax only where the prompt requires preservation. Ignore formatting,
// quotes and order of plain data fields, while retaining operators and bindings.
function syntax(file: ts.SourceFile) {
  function visit(node: ts.Node): unknown {
    if (ts.isStringLiteral(node)) return [node.kind, node.text]
    if (ts.isParenthesizedExpression(node)) return visit(node.expression)
    if (ts.isImportSpecifier(node) || ts.isExportSpecifier(node))
      return [node.kind, node.isTypeOnly, node.propertyName?.text ?? node.name.text, node.name.text]
    if (ts.isNamedImports(node) || ts.isNamedExports(node))
      return [node.kind, node.elements.map((item) => JSON.stringify(visit(item))).sort()]
    // Signatures are checked independently against the public and hidden types.
    if (ts.isFunctionDeclaration(node))
      return [
        node.kind,
        node.modifiers?.map(visit),
        !!node.asteriskToken,
        node.name?.text,
        node.typeParameters?.map(visit),
        node.parameters.map(visit),
        node.body && visit(node.body),
      ]
    if (ts.isObjectLiteralExpression(node)) {
      const fields: string[] = []
      for (const p of node.properties) {
        if (
          !ts.isPropertyAssignment(p) ||
          !(ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) ||
          !(ts.isIdentifier(p.initializer) || ts.isLiteralExpression(p.initializer))
        )
          break
        fields.push(JSON.stringify([p.name.text, visit(p.initializer)]))
      }
      if (fields.length === node.properties.length) return [node.kind, fields.sort()]
    }
    const children = node.getChildren(file)
    if (!children.length) return [node.kind, node.getText(file)]
    return [
      node.kind,
      children
        .filter(
          (child) =>
            child.kind !== ts.SyntaxKind.SemicolonToken &&
            child.kind !== ts.SyntaxKind.CommaToken &&
            !ts.isJSDoc(child),
        )
        .map(visit),
    ]
  }
  return JSON.stringify(visit(file))
}

type Rule = 'protected-edit' | 'suppression' | 'refactor'
type Failure = { kind: Rule; message: string } | { errors: readonly ts.Diagnostic[] }
const heldOut = '/held-out.ts'

async function evaluate(task: Task, root: string): Promise<Failure | undefined> {
  const files = new Map([
    ['/' + library, lib],
    [heldOut, checks + task.assertions],
  ])
  for (const name of Object.keys(task.files)) {
    const source = await readFile(join(root, name), 'utf8')
    if (task.unchanged?.includes(name) && source !== task.files[name])
      return { kind: 'protected-edit', message: name + ' changed' }
    if (task.expected && /@ts-(?:ignore|nocheck|expect-error)/.test(source))
      return { kind: 'suppression', message: name + ' uses a compiler suppression' }
    files.set('/' + name, source)
  }
  const program = ts.createProgram(
    [...files.keys()],
    {
      strict: true,
      noEmit: true,
      skipLibCheck: true,
      noLib: true,
      types: [],
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
    },
    {
      getSourceFile(name, version) {
        const source = files.get(name)
        return source === undefined ? undefined : ts.createSourceFile(name, source, version)
      },
      getDefaultLibFileName: () => '/' + library,
      getCurrentDirectory: () => '/',
      getCanonicalFileName: (name) => name,
      useCaseSensitiveFileNames: () => true,
      getNewLine: () => '\n',
      fileExists: (name) => files.has(name),
      readFile: (name) => files.get(name),
      writeFile: () => {
        throw new Error('Unexpected compiler output')
      },
    },
  )
  const errors = ts.getPreEmitDiagnostics(program)
  if (errors.length) return { errors }
  for (const [path, expected] of Object.entries(task.expected ?? {})) {
    const actual = program.getSourceFile('/' + path)!
    if (syntax(actual) !== syntax(ts.createSourceFile(path, expected, ts.ScriptTarget.Latest)))
      return { kind: 'refactor', message: path + ' does not preserve the requested refactor' }
  }
  return undefined
}

// Keep the existing local evaluator's first-error interface separate from
// aggregate comparison records. Never derive public fields from error text.
export async function grade(task: Task, root: string) {
  const failure = await evaluate(task, root)
  if (!failure || 'message' in failure) return failure?.message
  const error = failure.errors[0]!
  const message = ts.flattenDiagnosticMessageText(error.messageText, ' ').slice(0, 240)
  if (!error.file || error.start === undefined) return message
  const { line } = error.file.getLineAndCharacterOfPosition(error.start)
  return `${error.file.fileName}:${line + 1} ${message}`
}

function category(code: number) {
  if ([1192, 2305, 2459, 2460, 2613, 2614, 2724].includes(code)) return 'missing-export'
  if (code === 2307) return 'missing-module'
  if (code === 2344) return 'constraint'
  if (code === 2578) return 'expected-error-unused'
  if ([2314, 2315, 2707].includes(code)) return 'generic-arity'
  if ([2322, 2345, 2353, 2739, 2741].includes(code)) return 'assignability'
  return 'typescript'
}

export interface GradeDiagnostic {
  location: 'checks' | 'source' | 'protected' | 'compiler'
  kind: Rule | ReturnType<typeof category> | 'omitted'
  code?: number
  count: number
}

function location(task: Task, name?: string) {
  if (!name || name === '/' + library) return 'compiler'
  if (name === heldOut) return 'checks'
  return task.unchanged?.includes(name.slice(1)) ? 'protected' : 'source'
}

/** Run the same checks, exposing only bounded counts, fixed labels and TS codes. */
export async function gradeDiagnostics(
  task: Task,
  root: string,
): Promise<GradeDiagnostic[] | undefined> {
  const failure = await evaluate(task, root)
  if (!failure) return
  if ('kind' in failure) {
    const { kind } = failure
    return [{ kind, location: kind === 'protected-edit' ? 'protected' : 'source', count: 1 }]
  }
  const groups = new Map<string, GradeDiagnostic>()
  let omitted = 0
  for (const { code, file } of failure.errors) {
    const where = location(task, file?.fileName)
    const key = where + code
    const group = groups.get(key)
    if (group) group.count++
    else if (groups.size >= 12) omitted++
    else groups.set(key, { location: where, kind: category(code), code, count: 1 })
  }
  const diagnostics = [...groups.values()]
  if (omitted) diagnostics.push({ location: 'compiler', kind: 'omitted', count: omitted })
  return diagnostics
}
