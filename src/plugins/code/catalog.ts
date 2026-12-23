import type TS from 'typescript'

export interface Focus {
  file?: string
  query?: string
}
interface Source {
  readonly text: string
}

const perFile = 512
// Only cache specifiers of immutable snapshots. A new sibling may change
// resolution even when the importing file itself was not edited.
const specifiers = new WeakMap<Source, readonly string[]>()

export function importSpecifiers(ts: typeof TS, source: Source, bounded = false) {
  const cached = specifiers.get(source)
  // A discovery scan keeps one extra entry to signal overflow. Verification
  // needs every import, so never use an overflowing prefix as the full list.
  if (cached && (bounded || cached.length <= perFile)) return cached
  const refs = ts.preProcessFile(source.text, true, true).importedFiles
  const names = (bounded ? refs.slice(0, perFile + 1) : refs).map((ref) => ref.fileName)
  if (bounded || names.length <= perFile) specifiers.set(source, names)
  return names
}

// Only resolve local specifiers through the supplied in-memory host. The
// bounded discovery pass and the wider navigation catalog use the same rules.
export function relativeImports(
  ts: typeof TS,
  options: TS.CompilerOptions,
  host: TS.ModuleResolutionHost,
  name: string,
  source: Source,
  remaining = perFile,
) {
  const limit = Math.min(remaining, perFile)
  const specs = importSpecifiers(ts, source, true)
  const targets = new Set<string>()
  const names = new Set(specs.slice(0, limit))
  for (const fileName of names) {
    if (!fileName.startsWith('.')) continue
    const target = ts.resolveModuleName(fileName, name, options, host).resolvedModule
      ?.resolvedFileName
    if (target && host.fileExists(target)) targets.add(target)
  }
  return { targets, incomplete: specs.length > limit, count: names.size }
}

export function termsOf(query: string) {
  const lower = query.toLowerCase()
  return [...new Set(lower.match(/[\p{L}\p{N}_$]+/gu) ?? [lower])].slice(0, 8)
}

// One lightweight catalog per project. Source text never enters the TS program
// until selected. Relative imports resolve against these snapshots only.
export function catalog(ts: typeof TS, options: TS.CompilerOptions) {
  let files: ReadonlyMap<string, Source> = new Map()
  const direct = new Map<string, Set<string>>()
  let reverse: Map<string, string[]> | undefined
  const incomplete = new Set<string>()
  const host: TS.ModuleResolutionHost = {
    fileExists: (path) => files.has(path),
    readFile: (path) => files.get(path)?.text,
  }
  function imports(name: string) {
    const known = direct.get(name)
    if (known) return known
    const result = relativeImports(ts, options, host, name, files.get(name)!)
    if (result.incomplete) incomplete.add(name)
    direct.set(name, result.targets)
    return result.targets
  }
  // A scanner skips comments and literals without allocating an AST for the
  // whole catalog. Declarations beat mere word mentions at the selection cut.
  const scores = new WeakMap<Source, { query: string; score: number }>()
  function rank(query: string) {
    const terms = termsOf(query)
    const joined = terms.join('')
    const scanner = ts.createScanner(ts.ScriptTarget.Latest, true)
    // Keep compound names, but also find independent symbols. Short fragments
    // and TS keywords still score as text without triggering a scan on their own.
    const names = new Set([joined])
    for (const term of terms) {
      if (term === joined || term.length < 3) continue
      scanner.setText(term)
      if (scanner.scan() === ts.SyntaxKind.Identifier) names.add(term)
    }
    const decl = new Set([
      ts.SyntaxKind.FunctionKeyword,
      ts.SyntaxKind.ClassKeyword,
      ts.SyntaxKind.InterfaceKeyword,
      ts.SyntaxKind.TypeKeyword,
      ts.SyntaxKind.ConstKeyword,
      ts.SyntaxKind.LetKeyword,
      ts.SyntaxKind.VarKeyword,
      ts.SyntaxKind.EnumKeyword,
      ts.SyntaxKind.NamespaceKeyword,
    ])
    return Array.from(files, ([name, source]) => {
      const cached = scores.get(source)
      if (cached?.query === query) return { name, score: cached.score }
      const text = source.text.toLowerCase()
      const path = name.toLowerCase()
      const compound = text.includes(joined)
      let scan = compound
      let score = compound ? 4 : 0
      for (const term of terms) {
        if (path.includes(term)) score++
        if (!text.includes(term)) continue
        score += 2
        scan ||= names.has(term)
      }
      if (scan) {
        scanner.setText(source.text)
        let previous = ts.SyntaxKind.Unknown
        let boost = 0
        for (
          let token = scanner.scan();
          token !== ts.SyntaxKind.EndOfFileToken;
          token = scanner.scan()
        ) {
          if (
            token === ts.SyntaxKind.Identifier &&
            names.has(scanner.getTokenValue().toLowerCase())
          ) {
            boost = decl.has(previous) ? 10 : 2
            if (boost === 10) break
          }
          previous = token
        }
        score += boost
      }
      scores.set(source, { query, score })
      return { name, score }
    }).sort((a, b) => b.score - a.score)
  }
  function users() {
    if (reverse) return reverse
    reverse = new Map()
    for (const name of files.keys()) {
      for (const target of imports(name)) {
        const refs = reverse.get(target) ?? []
        refs.push(name)
        reverse.set(target, refs)
      }
    }
    return reverse
  }
  // Breadth first gives one shortest path per module, including through
  // barrels and cycles. Report the edge leading to each new module.
  function* trace(file: string, both = false) {
    const dependents = users()
    const queue = new Map([[file, 0]])
    for (const [via, hops] of queue) {
      const incoming = dependents.get(via) ?? []
      for (const name of both ? [...imports(via), ...incoming] : incoming) {
        if (queue.has(name)) continue
        queue.set(name, hops + 1)
        yield { name, via, hops: hops + 1 }
      }
    }
  }
  return {
    update(next: ReadonlyMap<string, Source>) {
      const changed = files.size !== next.size || [...next.keys()].some((name) => !files.has(name))
      if (changed) {
        direct.clear()
        reverse = undefined
        incomplete.clear()
      } else
        for (const [name, source] of next)
          if (files.get(name) !== source) {
            direct.delete(name)
            incomplete.delete(name)
            reverse = undefined
          }
      files = next
    },
    get incomplete() {
      return !!incomplete.size
    },
    trace,
    *order({ file, query }: Focus) {
      if (file && files.has(file)) {
        yield file
        for (const entry of trace(file, true)) yield entry.name
      } else if (query) {
        for (const item of rank(query)) yield item.name
        return
      }
      yield* files.keys()
    },
  }
}
