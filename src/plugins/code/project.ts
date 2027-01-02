import { readdirSync, readFileSync } from 'node:fs'
import { lstat, realpath } from 'node:fs/promises'
import { dirname, join, relative, sep } from 'node:path'
import type TS from 'typescript'
import { clip } from '../../shared.ts'
import { readText, resolvePath } from '../workspace/files.ts'
import { walk } from '../workspace/scan.ts'
import { catalog, importSpecifiers, relativeImports, termsOf, type Focus } from './catalog.ts'

const base = '/project/'
const maxFiles = 256
const maxBytes = 8 * 1024 * 1024
const statBatch = 128
const readBatch = 16
const assertions = new Map([
  [
    'AICodeEqual',
    'type AICodeEqual<A,B> = (<T>()=>T extends A?1:2) extends (<T>()=>T extends B?1:2) ? true : false',
  ],
  ['AICodeExpect', 'type AICodeExpect<T extends true> = T'],
])
export function typeAssertion(name: string, actual: string, expected: string) {
  return `type ${name} = AICodeExpect<AICodeEqual<${actual}, ${expected}>>`
}
export const virtual = (root: string, file: string) =>
  base + relative(root, file).split(sep).join('/')
export const display = (name: string) => name.slice(base.length)
const generated = /\/(?:dist|coverage|\.next)\//
export const isSource = (name: string) =>
  /\.(?:[cm]?[jt]s|[jt]sx)$/i.test(name) && !generated.test(name)
export const diagnosticText = (ts: typeof TS, issue: TS.Diagnostic) =>
  `TS${issue.code} ${ts.flattenDiagnosticMessageText(issue.messageText, ' ')}`

export function diagnosticToken(issue: TS.Diagnostic) {
  const start = issue.start ?? 0
  return issue.file?.text.slice(start, start + (issue.length ?? 0)) ?? ''
}

// The bounded compiler deliberately excludes installed packages.
export function missingModule(issue: TS.Diagnostic) {
  if (![2307, 2792, 2882, 7016].includes(issue.code)) return
  return /^['"]\.{1,2}(?:\/|['"])/.test(diagnosticToken(issue)) ? 'local' : 'external'
}

// Missing exports can surface as spelling suggestions or named/default hints.
// Only trust binding errors for modules in the indexed workspace.
export function localBindingError(p: Project, program: TS.Program, d: TS.Diagnostic) {
  const { file, start, code } = d
  if (
    !file ||
    start === undefined ||
    ![1192, 2305, 2306, 2459, 2460, 2613, 2614, 2724].includes(code)
  )
    return false
  const node = file.statements.find((s) => s.pos <= start && start < s.end)
  if (!node || !(p.ts.isImportDeclaration(node) || p.ts.isExportDeclaration(node))) return false
  const path = node.moduleSpecifier
  if (!path || !p.ts.isStringLiteral(path) || !p.ts.isExternalModuleNameRelative(path.text))
    return false
  if (code === 2306) return !!p.imports(file.fileName).get(path.text)
  const module = program.getTypeChecker().getSymbolAtLocation(path)
  return !!module?.declarations?.some((s) => p.files.has(s.getSourceFile().fileName))
}

export function syntaxExcerpt(text: string, pos: number) {
  const left = text.slice(Math.max(0, pos - 60), pos)
  return ' | ' + JSON.stringify(left + '▏' + text.slice(pos, pos + 32))
}

// Edits can move existing errors. In unchanged consumers the same message
// at a different location is a new failure. Each call compares a single file.
export function* newDiagnostics(
  ts: typeof TS,
  before: readonly TS.Diagnostic[],
  after: readonly TS.Diagnostic[],
) {
  if (!before.length) return yield* after
  const unchanged = before[0]?.file && before[0].file.text === after[0]?.file?.text
  const identity = (error: TS.Diagnostic) => {
    const message = diagnosticText(ts, error)
    return unchanged ? [error.start, error.length, message].join(':') : message
  }
  const previous = new Map<string, number>()
  for (const error of before) {
    const key = identity(error)
    previous.set(key, (previous.get(key) ?? 0) + 1)
  }
  for (const error of after) {
    const key = identity(error)
    const old = previous.get(key) ?? 0
    if (old) previous.set(key, old - 1)
    else yield error
  }
}

/** Expand only a local type declaration. No expression evaluation or global symbols. */
export function expandAlias(ts: typeof TS, program: TS.Program, file: string, query: string) {
  const source = program.getSourceFile(file)
  const alias = source?.statements.find(
    (node): node is TS.TypeAliasDeclaration =>
      ts.isTypeAliasDeclaration(node) && node.name.text === query,
  )
  if (!alias) throw Error('Declare a top-level type alias matching query in probe source')
  const checker = program.getTypeChecker()
  const type = checker.getTypeFromTypeNode(alias.type)
  return clip(checker.typeToString(type, alias, ts.TypeFormatFlags.InTypeAlias), 400)
}

export function referencedAlias(
  ts: typeof TS,
  checker: TS.TypeChecker,
  node: TS.TypeReferenceNode,
) {
  let symbol = checker.getSymbolAtLocation(node.typeName)
  if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol)
  return symbol?.declarations?.find(ts.isTypeAliasDeclaration)
}

export function positionOf(source: TS.SourceFile | undefined, line?: number, column?: number) {
  if (!line || !column) throw new Error('Provide path, line and column (1-based)')
  const starts = source?.getLineStarts()
  const start = starts?.[line - 1]
  if (
    !source ||
    !starts ||
    start === undefined ||
    column < 1 ||
    start + column - 1 >= (starts[line] ?? source.text.length)
  )
    throw new Error('Position outside file')
  return start + column - 1
}

/** Pin the public tests once at startup, before any model or tool can edit them. */
export async function contractFiles(root: string, paths: readonly string[]) {
  const files = new Map<string, string>()
  const signal = new AbortController().signal
  const budget = { remaining: maxBytes }
  if (paths.length > maxFiles) throw new RangeError('Too many TypeScript contract files')
  for (const path of paths) {
    if (!/\.ts$/.test(path) || /\.d\.ts$/.test(path))
      throw new Error('Expected a non-declaration .ts contract file')
    const file = await resolvePath(root, path, signal)
    const name = virtual(root, await realpath(file))
    if (!isSource(name)) throw new Error('Contract outside the source index')
    if (!files.has(name)) files.set(name, (await readText(file, signal, budget)).content)
  }
  return files
}

export function project(
  ts: typeof TS,
  root: string,
  contracts: ReadonlyMap<string, string> = new Map(),
  codeLib?: string,
  isolated = false,
) {
  const nameOf = (file: string) => virtual(root, file)
  async function sourceName(path: string, signal: AbortSignal) {
    const requested = await resolvePath(root, path, signal)
    const canonical = await realpath(requested)
    signal.throwIfAborted()
    // Never create two virtual scripts for case variants on insensitive filesystems.
    // Canonical identities also match read-only contracts.
    if (
      canonical !== requested &&
      canonical.normalize().toLowerCase() !== requested.normalize().toLowerCase()
    )
      throw Error('Links are not allowed')
    return nameOf(canonical)
  }
  const script = (text: string, version: string, size = Buffer.byteLength(text)) => ({
    text,
    version,
    size,
    snapshot: ts.ScriptSnapshot.fromString(text),
  })
  type Files = Map<string, ReturnType<typeof script>>
  let files: Files = new Map()
  let revision = 0
  const options: TS.CompilerOptions = {
    allowJs: true,
    checkJs: true,
    target: ts.ScriptTarget.ES2024,
    strict: true,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    jsx: ts.JsxEmit.Preserve,
    allowImportingTsExtensions: !isolated,
    skipDefaultLibCheck: true,
    types: [],
    noEmit: true,
  }
  // No host call falls through to ts.sys. Only exact entries of the compiler's
  // bundled library manifest can be loaded from disk during module resolution.
  const libDir = dirname(ts.getDefaultLibFilePath(options))
  const manifest = new Map(
    readdirSync(libDir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && /^lib\..*\.d\.ts$/.test(entry.name))
      .map((entry) => ['/lib/' + entry.name, join(libDir, entry.name)]),
  )
  const standard = codeLib ?? 'es2024'
  const library = '/lib/lib.' + standard + '.d.ts'
  if (!/^es(?:5|20\d\d|next)$/.test(standard) || !manifest.has(library))
    throw new Error('Expected a bundled ECMAScript library such as es5 or es2024')
  const libraries: Files = new Map()
  function lookup(name: string) {
    const path = manifest.get(name)
    if (!path) return files.get(name)
    if (!libraries.has(name)) libraries.set(name, script(readFileSync(path, 'utf8'), '1'))
    return libraries.get(name)
  }
  const host: TS.LanguageServiceHost = {
    getCompilationSettings: () => options,
    getProjectVersion: () => String(revision),
    getScriptFileNames: () => Array.from(files.keys()),
    getScriptVersion: (name) => lookup(name)?.version ?? '',
    getScriptSnapshot: (name) => lookup(name)?.snapshot,
    getCurrentDirectory: () => base,
    getDefaultLibFileName: () => library,
    useCaseSensitiveFileNames: () => true,
    fileExists: (name) => files.has(name) || manifest.has(name),
    readFile: (name) => lookup(name)?.text,
    readDirectory: () => [],
    getDirectories: () => [],
  }
  const registry = ts.createDocumentRegistry(true, base)
  const service = ts.createLanguageService(host, registry)
  const wide = catalog(ts, options)
  let snapshots: Files = new Map()

  // Share parsing within one project. Virtual revisions must never collide
  // with disk versions or with another preview of the same path.
  let serial = 0
  function overlay(signal: AbortSignal, roots?: () => string[]) {
    // Synthetic consumer examples can name the exact virtual source, including its suffix.
    const settings = roots ? { ...options, allowImportingTsExtensions: true } : options
    const changes: Files = new Map()
    let version = ''
    const service = ts.createLanguageService(
      {
        ...host,
        getProjectVersion: () => version,
        getCompilationSettings: () => settings,
        getScriptFileNames: roots ?? host.getScriptFileNames,
        getScriptVersion: (name) => changes.get(name)?.version ?? host.getScriptVersion(name),
        getScriptSnapshot: (name) => changes.get(name)?.snapshot ?? host.getScriptSnapshot(name),
        // Leave fileExists unchanged so synthetic roots cannot satisfy real imports.
        readFile: (name) => changes.get(name)?.text ?? host.readFile(name),
        getCancellationToken: () => ({ isCancellationRequested: () => signal.aborted }),
      },
      registry,
    )
    return {
      service,
      set(name: string, text: string) {
        version = 'overlay:' + ++serial
        changes.set(name, script(text, version))
      },
      [Symbol.dispose]: () => service.dispose(),
    }
  }

  // Ordinary probes have a single root. Proposed edits must also satisfy
  // the pinned contracts, using only indexed snapshots and bundled libraries.
  function probe(
    text: string,
    signal: AbortSignal,
    owner?: TS.SourceFile,
    variant?: { file: string; text: string; mode?: 'inline' | 'workspace' },
  ) {
    signal.throwIfAborted()
    // Internal examples use a private overlay of the owning source so both file-local
    // helpers and relative imports resolve as they would in the project.
    let file = owner?.fileName ?? base + 'probe.ts'
    // A standalone semicolon is a statement (TS1036 in declaration files).
    // Internal examples begin with a type declaration on a fresh line.
    // A workspace trial overlays the actual edited file. Avoid introducing
    // a probe.ts that could change how an existing import resolves.
    const inline = variant?.mode === 'inline'
    if (inline) {
      file = variant.file
      text = variant.text + '\n' + text
    } else if (owner) text = owner.text + '\n' + text
    else for (let n = 1; files.has(file); n++) file = base + 'probe-' + n + '.ts'
    const trial = overlay(signal, () => {
      if (inline) return host.getScriptFileNames()
      return variant ? [file, ...(variant.mode === 'workspace' ? files : contracts).keys()] : [file]
    })
    if (variant && !inline) trial.set(variant.file, variant.text)
    trial.set(file, text)
    // Append only missing type helpers. Existing declarations and imports win,
    // diagnostics keep their original positions and no helper enters globals.
    if (!owner && !inline && text.includes('AICode')) {
      try {
        const program = trial.service.getProgram()!
        const source = program.getSourceFile(file)!
        const checker = program.getTypeChecker()
        const missing = new Set<string>()
        function visit(node: TS.Node) {
          if (ts.isTypeReferenceNode(node) && ts.isIdentifier(node.typeName)) {
            const name = node.typeName.text
            const helper = assertions.get(name)
            if (
              helper &&
              !checker.resolveName(name, node, ts.SymbolFlags.Type | ts.SymbolFlags.Alias, false)
            )
              missing.add(helper)
          }
          ts.forEachChild(node, visit)
        }
        // Keep parse errors on the submitted text, including at end of input.
        if (!program.getSyntacticDiagnostics(source).length) visit(source)
        if (missing.size) trial.set(file, [text, 'export {}', ...missing].join('\n'))
      } catch (error) {
        trial[Symbol.dispose]()
        throw error
      }
    }
    return { ...trial, file }
  }
  // Ask the same TS resolver for candidate paths. Real reads still go through
  // resolvePath/readText and share the index's count and byte limits.
  function addImports(names: Set<string>, name: string, text: string) {
    const candidates: TS.ModuleResolutionHost = {
      fileExists(path) {
        if (path.startsWith(base) && isSource(path) && names.size < maxFiles) names.add(path)
        return false
      },
      readFile: () => undefined,
    }
    for (const fileName of new Set(importSpecifiers(ts, { text }))) {
      if (names.size >= maxFiles) break
      if (fileName.startsWith('.')) ts.resolveModuleName(fileName, name, options, candidates)
    }
    return names
  }
  const related = new Set<string>()
  for (const [name, text] of contracts) addImports(related, name, text)
  const edges = new Map<string, Map<string, string | undefined>>()
  function imports(name: string) {
    const cached = edges.get(name)
    if (cached) return cached
    const targets = new Map<string, string | undefined>()
    const entry = files.get(name)
    if (entry) {
      for (const fileName of new Set(importSpecifiers(ts, entry))) {
        const target = ts.resolveModuleName(fileName, name, options, host).resolvedModule
          ?.resolvedFileName
        targets.set(fileName, target && files.has(target) ? target : undefined)
      }
      edges.set(name, targets)
    }
    return targets
  }
  let partial = false
  let linked = false

  async function inspect(file: string) {
    const stat = await lstat(file, { bigint: true }).catch(() => undefined)
    if (!stat?.isFile() || stat.nlink !== 1n) return
    return {
      file,
      size: Number(stat.size),
      version: [stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':'),
    }
  }

  async function scan(signal: AbortSignal, modified?: ReadonlySet<string>, focus?: Focus) {
    const found: Files = new Map()
    const ceiling = focus ? 4096 : maxFiles
    const budget = focus ? maxBytes * 3 : maxBytes
    let remaining = budget
    const priority = new Set(focus?.file ? [focus.file] : [])
    for (const name of [...contracts.keys(), ...(modified ?? []), ...related]) priority.add(name)
    const paths = new Map<string, string>()
    async function locate(names: string[]) {
      const resolved = await Promise.all(
        names.map((name) => {
          if (!name.startsWith(base) || !isSource(name)) return
          return resolvePath(root, display(name), signal).catch(() => undefined)
        }),
      )
      signal.throwIfAborted()
      // Preserve resolver order when competing for the file and byte budgets.
      for (const [i, file] of resolved.entries()) if (file) paths.set(names[i]!, file)
    }
    // Edited files share the same path checks and byte budget, but get first
    // claim on the index even if they are deep in a large source tree.
    const initial = [...priority]
    while (initial.length && paths.size < ceiling)
      await locate(initial.splice(0, Math.min(readBatch, ceiling - paths.size)))
    let skipped = initial.length > 0
    let skippedLink = false
    // In a verification scan, keep just the names beyond the semantic cap.
    // A later re-export may be in any directory visited by the bounded walk.
    const roots = focus ? [] : [...paths.keys()]
    const discoveryLimit = roots.length ? 4096 : ceiling
    // Skip generated trees before spending the scan budget. An uninspected
    // link elsewhere could hide consumers, so a rename cannot assume coverage.
    for await (const file of walk(root, signal, {
      skip: (name) => generated.test('/' + name + '/'),
      onLink: () => {
        skippedLink = true
      },
    })) {
      if (!file) {
        skipped = true
        break
      }
      const name = nameOf(file)
      if (!isSource(name) || priority.has(name)) continue
      if (paths.size >= discoveryLimit) {
        skipped = true
        break
      }
      paths.set(name, file)
    }
    // Limit open files and reuse unchanged snapshots.
    async function load(name: string, item: Awaited<ReturnType<typeof inspect>>) {
      signal.throwIfAborted()
      if (!item || item.size > 1024 * 1024 || item.size > remaining) return
      const { file, size, version } = item
      remaining -= size
      const previous = files.get(name) ?? snapshots.get(name)
      if (previous?.version === version) return previous
      try {
        const { content, stat } = await readText(file, signal)
        if (stat.size === size) return script(content, version, size)
      } catch {
        signal.throwIfAborted()
      }
      return undefined
    }
    async function loadChunk(chunk: string[]) {
      const states = await Promise.all(chunk.map((name) => inspect(paths.get(name)!)))
      // Check metadata in larger batches, retaining read order and the open-file cap.
      for (let start = 0; start < chunk.length && remaining; start += readBatch) {
        const names = chunk.slice(start, start + readBatch)
        const items = await Promise.all(names.map((name, i) => load(name, states[start + i])))
        for (const [i, item] of items.entries()) if (item) found.set(names[i]!, item)
      }
    }
    // Consume root files and their relative dependencies breadth first. The
    // TS resolver sees only checked workspace paths, never native files, config
    // or packages. Failed reads also count against the 256-file allowance.
    const selected = new Set(roots)
    if (roots.length) {
      function enqueue(name: string) {
        if (selected.has(name) || roots.length >= maxFiles) return
        selected.add(name)
        roots.push(name)
      }
      // A truncated walk can miss the entire target directory. In that case
      // allow a bounded set of TS candidate names through the same path checks
      // as explicit roots. No directory enumeration or extra content budget.
      const missing: string[] = []
      let lookupsLeft = skipped ? maxFiles : 0
      const candidates: TS.ModuleResolutionHost = {
        fileExists(name) {
          if (paths.has(name)) return true
          if (
            lookupsLeft &&
            !priority.has(name) &&
            name.startsWith(base) &&
            isSource(name) &&
            name.length <= 2048 + base.length
          ) {
            priority.add(name)
            missing.push(name)
            lookupsLeft--
          }
          return false
        },
        readFile: () => undefined,
      }
      let importsLeft = 4096
      for (let start = 0; start < roots.length && remaining;) {
        const chunk = roots.slice(start, start + readBatch)
        start += chunk.length
        await loadChunk(chunk)
        for (const name of chunk) {
          signal.throwIfAborted()
          if (roots.length >= maxFiles || !importsLeft) break
          const source = found.get(name)
          if (!source) continue
          const result = relativeImports(ts, options, candidates, name, source, importsLeft)
          importsLeft -= result.count
          for (const target of result.targets) enqueue(target)
        }
        while (missing.length && roots.length < maxFiles) {
          const names = missing.splice(0, readBatch)
          await locate(names)
          for (const name of names) if (paths.has(name)) enqueue(name)
        }
      }
    }
    const order = [...paths.keys()]
      .filter((name) => !selected.has(name))
      .slice(0, ceiling - selected.size)
    // Prefer siblings before general candidates when a large tree also exceeds
    // the discovery byte budget.
    if (focus?.file) {
      const folder = dirname(focus.file)
      const rank = (name: string) => (name === focus.file ? 0 : dirname(name) === folder ? 1 : 2)
      order.sort((a, b) => rank(a) - rank(b))
    } else if (focus?.query && order.length > maxFiles) {
      const terms = termsOf(focus.query)
      const scores = new Map(
        order.map((name) => [
          name,
          terms.filter((term) => name.toLowerCase().includes(term)).length,
        ]),
      )
      order.sort((a, b) => scores.get(b)! - scores.get(a)!)
    }
    for (let start = 0; start < order.length && remaining; start += statBatch)
      await loadChunk(order.slice(start, start + statBatch))
    if (found.size < paths.size) skipped = true
    signal.throwIfAborted()
    let next = found
    if (focus) {
      snapshots = found
      wide.update(found)
      if (found.size > maxFiles || budget - remaining > maxBytes) {
        skipped = true
        next = new Map()
        let bytes = maxBytes
        for (const name of wide.order(focus)) {
          if (next.has(name)) continue
          const entry = found.get(name)!
          if (entry.size > bytes) continue
          next.set(name, entry)
          bytes -= entry.size
          if (next.size === maxFiles) break
        }
      }
    }
    const changedSet = next.size !== files.size || [...next.keys()].some((name) => !files.has(name))
    if (changedSet || [...next].some(([name, entry]) => files.get(name) !== entry)) {
      if (changedSet) {
        service.cleanupSemanticCache()
        edges.clear()
      } else for (const [name, entry] of next) if (files.get(name) !== entry) edges.delete(name)
      files = next
      revision++
    }
    partial = skipped
    linked = skippedLink
  }

  let pending: { signal: AbortSignal; task: Promise<void>; key: string } | undefined
  function refresh(signal: AbortSignal, priority?: ReadonlySet<string>, focus?: Focus) {
    // Only share scans with identical priorities. A parallel lookup of a
    // different path must not accidentally inherit the previous file set.
    const key = JSON.stringify([focus?.file, focus?.query, ...(priority ?? [])])
    if (pending?.signal === signal && pending.key === key) return pending.task
    const previous = pending?.task
    const task = (async () => {
      if (previous) await Promise.allSettled([previous])
      signal.throwIfAborted()
      await scan(signal, priority, focus)
      if (isolated && (partial || linked))
        throw Error('Isolated TypeScript check needs a complete index')
    })().finally(() => {
      if (pending?.task === task) pending = undefined
    })
    pending = { signal, task, key }
    return task
  }
  return {
    ts,
    contracts,
    codeLib,
    isolated,
    service,
    host,
    nameOf,
    sourceName,
    imports,
    overlay,
    probe,
    probeImports: (text: string) => addImports(new Set(), base + 'probe.ts', text),
    get files() {
      return files
    },
    get partial() {
      return partial
    },
    get revision() {
      return revision
    },
    get complete() {
      return !partial && !linked
    },
    refresh,
    focus(signal: AbortSignal, focus: Focus) {
      return refresh(signal, undefined, focus.file || focus.query ? focus : undefined)
    },
    impact: (file: string) => wide.trace(file),
    get incompleteImpact() {
      return wide.incomplete
    },
  }
}

export type Project = ReturnType<typeof project>

export interface CodeWorkspace {
  root: string
  contracts: Project['contracts']
  getProject(): Project
}
