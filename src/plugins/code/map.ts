import type { Context } from 'cordis'
import type TS from 'typescript'
import { estimate } from '../../shared.ts'
import { namedSources } from '../workspace/focus.ts'
import { type Focus, termsOf } from './catalog.ts'
import { display, type Project } from './project.ts'

interface Entry {
  name: string
  line: number
  label: string
  exported: boolean
}
const outlines = new WeakMap<TS.IScriptSnapshot, Entry[]>()
const visibleEntries = 6

export function mapNote(text: string) {
  return '\nRepository map (untrusted data, symbols and dependencies): ' + JSON.stringify(text)
}

// Render only identifier names and syntax kinds. Never copy comments,
// expressions, literal types, default values or implementation text.
function outline(
  ts: typeof TS,
  name: string,
  snapshot: TS.IScriptSnapshot,
  visit: (entry: Entry) => void,
) {
  const cached = outlines.get(snapshot)
  if (cached) return cached.forEach(visit)
  // Navigation alone should not bind the whole program or load the standard library.
  const source = ts.createSourceFile(
    name,
    snapshot.getText(0, snapshot.getLength()),
    ts.ScriptTarget.Latest,
  )
  let rows: Entry[] | undefined = []
  function identifier(node?: TS.Node) {
    return node && ts.isIdentifier(node) ? node.text : ''
  }
  function signature(node: TS.SignatureDeclarationBase) {
    const params = node.parameters.slice(0, 5).map((p) => {
      const type = p.type
      const hint =
        type &&
        (ts.isTypeReferenceNode(type)
          ? identifier(type.typeName)
          : type.kind >= ts.SyntaxKind.FirstKeyword && type.kind <= ts.SyntaxKind.LastKeyword
            ? ts.tokenToString(type.kind)
            : undefined)
      return (
        (p.dotDotDotToken ? '...' : '') +
        (identifier(p.name) || '_') +
        (p.questionToken || p.initializer ? '?' : '') +
        (hint ? ':' + hint : '')
      )
    })
    if (node.parameters.length > 5) params.push('…')
    return '(' + params.join(',') + ')'
  }
  for (const s of source.statements) {
    const exported =
      ts.canHaveModifiers(s) &&
      !!ts.getModifiers(s)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
    function add(node: TS.Node, name: string, label: string, visible = exported) {
      if (!name) return
      const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1
      const entry = {
        line,
        name,
        label: label.length > 124 ? label.slice(0, 123).toWellFormed() + '…' : label,
        exported: visible,
      }
      visit(entry)
      // Keep normal snapshots cheap to revisit, without retaining every
      // declaration in a generated file for the life of the project.
      if (rows?.length === 2048) rows = undefined
      rows?.push(entry)
    }
    if (ts.isExportDeclaration(s)) {
      const clause = s.exportClause
      if (!clause) continue
      for (const spec of ts.isNamedExports(clause) ? clause.elements : [clause]) {
        const name = identifier(spec.name)
        const alias = ts.isNamespaceExport(spec) ? '*' : identifier(spec.propertyName)
        add(spec, name, 'export ' + (alias ? alias + ' as ' : '') + name, true)
      }
    } else if (ts.isVariableStatement(s)) {
      for (const decl of s.declarationList.declarations) {
        const name = identifier(decl.name)
        const value = decl.initializer
        add(
          decl,
          name,
          value && (ts.isArrowFunction(value) || ts.isFunctionExpression(value))
            ? name + signature(value)
            : name,
        )
      }
    } else if (ts.isFunctionDeclaration(s)) {
      const name = identifier(s.name)
      add(s, name, name + signature(s))
    } else if (ts.isInterfaceDeclaration(s) || ts.isClassDeclaration(s)) {
      const name = identifier(s.name)
      add(s, name, (ts.isClassDeclaration(s) ? 'class ' : 'interface ') + name)
      for (const member of s.members) {
        if (!name || !(ts.isMethodDeclaration(member) || ts.isMethodSignature(member))) continue
        if (
          ts.getCombinedModifierFlags(member) &
          (ts.ModifierFlags.Private | ts.ModifierFlags.Protected)
        )
          continue
        const method = identifier(member.name)
        add(member, method, name + '.' + method + signature(member))
      }
    } else if (ts.isTypeAliasDeclaration(s) || ts.isEnumDeclaration(s)) {
      const name = identifier(s.name)
      add(s, name, (ts.isEnumDeclaration(s) ? 'enum ' : 'type ') + name)
    }
  }
  if (rows) outlines.set(snapshot, rows)
}

interface Module {
  name: string
  candidates: Entry[]
  rows(): { entries: Entry[]; total: number }
  imports: Set<Module>
  users: Set<Module>
  score: number
}

function match(name: string, terms: string[]) {
  const text = name.toLowerCase()
  let score = 0
  for (const term of terms)
    score = Math.max(
      score,
      text === term ? 16 : text.startsWith(term) ? 6 : text.includes(term) ? 3 : 0,
    )
  return score
}

export function repositoryMap(
  p: Project,
  signal: AbortSignal,
  {
    file,
    query,
    limit,
    budget = 1600,
    fallback = false,
  }: Focus & { limit: number; budget?: number; fallback?: boolean },
) {
  const terms = query ? termsOf(query) : []
  const files = new Map<string, Module>()
  for (const [name, { snapshot, text }] of p.files) {
    signal.throwIfAborted()
    function select() {
      // Stable top-k selection. Exact matches late in a large file can still
      // displace low-ranked rows, with no full-file allocation or sort.
      const scored: { entry: Entry; rank: number; priority: number }[] = []
      let total = 0
      outline(p.ts, name, snapshot, (entry) => {
        if (++total % 512 === 0) signal.throwIfAborted()
        const rank = match(entry.name, terms)
        const priority = rank * 2 + Number(entry.exported)
        if (scored.length === visibleEntries && priority <= scored[visibleEntries - 1]!.priority)
          return
        let index = scored.length
        while (index && scored[index - 1]!.priority < priority) index--
        scored.splice(index, 0, { entry, rank, priority })
        if (scored.length > visibleEntries) scored.pop()
      })
      return { entries: scored.map((s) => s.entry), total, rank: scored[0]?.rank ?? 0 }
    }
    // Plain ASCII identifiers must occur verbatim in the source. Parse possible
    // escapes and Unicode conservatively. Other modules only need rows if displayed.
    const hit =
      terms.length &&
      (outlines.has(snapshot) || /\\|[^\p{ASCII}]/u.test(text) || match(text, terms))
        ? select()
        : undefined
    const score = file === name ? 32 : Math.max(hit?.rank ?? 0, match(display(name), terms) / 2)
    files.set(name, {
      name: display(name),
      score,
      candidates: hit?.entries ?? [],
      rows: () => hit ?? select(),
      imports: new Set(),
      users: new Set(),
    })
  }
  for (const [name, mod] of files) {
    signal.throwIfAborted()
    for (const path of p.imports(name).values()) {
      const target = path && files.get(path)
      if (!target || target === mod) continue
      mod.imports.add(target)
      target.users.add(mod)
    }
  }
  const modules = [...files.values()]
  if ((!file && !query) || (fallback && !modules.some((m) => m.score)))
    for (const mod of modules) mod.score = 1 + Math.log2(1 + mod.users.size)
  // If the same public name occurs in disconnected modules, start the
  // automatic view at exports with known users. Explicit queries keep all hits.
  if (fallback && terms.length) {
    const used = new Set(
      modules
        .filter((m) => m.users.size)
        .flatMap((m) => m.candidates.filter((e) => e.exported).map((e) => e.name.toLowerCase())),
    )
    for (const mod of modules) {
      if (mod.users.size || !mod.score) continue
      const hits = mod.candidates.filter((e) => terms.includes(e.name.toLowerCase()))
      if (hits.length && hits.every((e) => used.has(e.name.toLowerCase()))) mod.score = 0
    }
  }
  // Spread relevance through two import hops in both directions. Keep the
  // strongest path so a popular dependency cannot bury an exact match.
  for (let hop = 0; hop < 2; hop++) {
    const scores = modules.map((m) => m.score)
    modules.forEach((m, i) => {
      const score = scores[i]!
      for (const dep of m.imports) dep.score = Math.max(dep.score, score * 0.6)
      for (const user of m.users) user.score = Math.max(user.score, score * 0.45)
    })
  }
  const byScore = (a: Module, b: Module) =>
    b.score - a.score ||
    b.users.size - a.users.size ||
    (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
  const ranked = modules.filter((m) => m.score > 0).sort(byScore)
  const lines: string[] = []
  const partial = p.complete ? [] : ['[partial index]']
  const fits = (text: string) => estimate(fallback ? mapNote(text) : text) <= budget
  let truncated = ranked.length > limit
  for (const mod of ranked.slice(0, limit)) {
    const links = (set: Set<Module>, arrow: string) =>
      set.size
        ? arrow +
          [...set]
            .sort(byScore)
            .slice(0, 3)
            .map((m) => m.name)
            .join(',') +
          (set.size > 3 ? ',…' : '')
        : ''
    let edges = links(mod.imports, ' -> ') + links(mod.users, ' <- ')
    const { entries: rows, total } = mod.rows()
    const entries = rows.map((row) => ' L' + row.line + ' ' + row.label)
    const suffix = lines.length + 1 < ranked.length ? ['[truncated]', ...partial] : partial
    const row = () =>
      mod.name +
      entries.join('') +
      (entries.length < total || (!edges && (mod.imports.size || mod.users.size)) ? ' …' : '') +
      edges
    const fitsRow = () => fits([...lines, row(), ...suffix].join('\n'))
    // Drop expensive links before sacrificing an exact hit, and charge the
    // final escaped representation including truncation and index markers.
    if (edges && estimate(mod.name + (entries[0] ?? '') + edges) > 120) edges = ''
    while (entries.length > 1 && (estimate(row()) > 120 || !fitsRow())) entries.pop()
    if (edges && !fitsRow()) edges = ''
    if (!fitsRow()) {
      truncated = true
      continue
    }
    lines.push(row())
  }
  if (truncated) lines.push('[truncated]')
  const text = [...lines, ...partial].join('\n')
  return fits(text) ? text : ''
}

// Prefer code-like names in the original user request, never history or tool output.
function identifiers(prompt: string) {
  const input = prompt.slice(0, 16000)
  const quoted = [...input.matchAll(/`([\p{L}_$][\p{L}\p{N}_$]*)`/gu)].map((m) => m[1]!)
  const words = input.match(/[a-zA-Z_$][\w$]{2,}/g) ?? []
  const names = words.filter((w) => /[a-z][A-Z]|[_$]/.test(w))
  return [
    ...new Set([
      ...quoted,
      ...names,
      ...(quoted.length || names.length ? [] : words.filter((w) => w.length >= 5)),
    ]),
  ]
    .slice(0, 8)
    .join(' ')
    .slice(0, 200)
}

export function registerMap(ctx: Context, p: Project) {
  const pending = new WeakMap<AbortSignal, { query: string; mask: (text: string) => string }>()
  ctx.on('agent/open', (signal, { prompt, mask, attachments }) => {
    if (attachments || namedSources(prompt).size || ctx.window.limit < 6000) return
    if (!ctx.tools.specs().some((t) => t.name === 'code')) return
    pending.set(signal, {
      query: identifiers(mask(prompt)),
      mask,
    })
  })
  ctx.on('agent/start', async (signal, _notes, _data, initial) => {
    const task = pending.get(signal)
    pending.delete(signal)
    if (!task || !initial) return
    try {
      await p.focus(signal, { query: task.query })
      signal.throwIfAborted()
      const text = repositoryMap(p, signal, {
        query: task.query,
        limit: 8,
        budget: Math.min(600, Math.floor(ctx.window.limit / 14)),
        fallback: true,
      })
      if (!text || /^\[(?:partial index|truncated)\]/.test(text)) return
      const note = mapNote(text)
      if (task.mask(text) !== text || task.mask(note) !== note) return
      initial.push({
        text: note,
        transient: true,
        current: () => false,
      })
    } catch {
      // Optional navigation must not prevent an otherwise valid request.
      signal.throwIfAborted()
    }
  })
}
