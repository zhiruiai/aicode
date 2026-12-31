import { posix } from 'node:path'
import type { Context } from 'cordis'
import type TS from 'typescript'
import { namedSources } from '../workspace/focus.ts'
import { display, type Project } from './project.ts'

// Strong entry-point wording wins over "from" (which can name either end
// of a re-export). A tie is not an instruction to modify both modules.
function role(before: string, after: string) {
  if (
    /(?:\b(?:entry(?:[- ]?point| file)?|barrel|public api)|入口(?:文件)?)\s*[:：]?\s*$/i.test(
      before,
    ) ||
    /^\s*(?:(?:as|is) (?:the )?(?:public )?(?:entry|barrel)|(?:作为|为|是)(?:公共)?入口)/i.test(
      after,
    )
  )
    return 4
  if (/(?:\b(?:via|through|into|to)|通过|经由|导出到)\s*$/i.test(before)) return 3
  if (/从\s*$/.test(before) && /^\s*(?:中|里)?导出/.test(after)) return 1
  if (
    /\b(?:re-?)?exports?\b[^.!?\n]{0,96}\b(?:in|at)\s*$/i.test(before) ||
    /^\s*(?:(?:(?:to |should |must )(?:re-?)?|re-?)exports?\b|中?(?:重新|再)?导出)/i.test(after)
  )
    return 2
  return /\b(?:re-?)?exports?\b[^.!?\n]{0,96}\bfrom\s*$/i.test(before) ? 1 : 0
}

function request(prompt: string, sourceName: (path: string) => string) {
  if (!/(?:\b(?:re-?)?exports?\b|\bentry[- ]?point\b|导出|入口)/i.test(prompt)) return
  const paths = [...namedSources(prompt)].sort((a, b) => b.length - a.length)
  if (paths.length < 2) return
  let text = prompt.replaceAll('\\', '/').replace(/[`'"#]/g, '')
  paths.forEach((path, i) => {
    text = text.replaceAll(path, '#' + i)
  })
  text = text.replaceAll('./#', '#')
  const files = paths.map(sourceName)
  const scores = files.map(() => 0)
  const sources = new Set<string>()
  const excluded = new Set<string>()
  for (const { index: at, 1: id } of text.matchAll(/#(\d)/g)) {
    const i = Number(id)
    const before = text.slice(Math.max(0, at - 128), at)
    const after = text.slice(at + 2, at + 66)
    if (
      /(?:\b(?:not|dont|without|never|leave)\b|不要|无需|不得|禁止)[^#.!?。\n,，]{0,64}$/i.test(
        before,
      ) ||
      /\b(?:not|dont|without|never)\s+(?:re-?)?export[^.!?。;\n,，]*$/i.test(before) ||
      /^\s*(?:exports?\s+)?(?:unchanged|alone|untouched|不变|不动)/i.test(after)
    )
      excluded.add(files[i]!)
    const rank = role(before, after)
    scores[i] = Math.max(scores[i]!, rank)
    if (rank === 1) sources.add(files[i]!)
  }
  for (const file of excluded) scores[files.indexOf(file)] = 0
  const highest = Math.max(...scores)
  if (highest && scores.indexOf(highest) !== scores.lastIndexOf(highest)) return
  const entry = highest ? files[scores.indexOf(highest)] : undefined
  if (entry) sources.delete(entry)
  const source = sources.size === 1 ? [...sources][0] : undefined
  const names = new Set<string>()
  const types = new Set<string>()
  for (const m of text.matchAll(
    /\b(?:re-?)?exports?\s+(type\s+)?([A-Za-z_$][\w$]*(?:(?:,\s*|\s+and\s+)[A-Za-z_$][\w$]*)*)\s+(?:as|from|through|in|via|at|to)\b/gi,
  )) {
    for (const name of m[2]!.split(/,\s*|\s+and\s+/i)) {
      if (/^(?:it|them|this|these|that|all)$/i.test(name)) continue
      names.add(name)
      if (m[1]) types.add(name)
    }
  }
  const pair = /\bboth types\b|两个类型|两种类型/i.test(text)
  const inferred = !names.size && !pair
  if (inferred) for (const name of text.match(/[A-Za-z_$][\w$]*/g) ?? []) names.add(name)
  const aliases = new Map<string, string>()
  for (const m of text.matchAll(/([A-Za-z_$][\w$]*)\s+as\s+(?:(?:a|an)\s+)?([A-Za-z_$][\w$]*)/g)) {
    if (/^(?:type|interface)$/.test(m[2]!)) types.add(m[1]!)
    if (/^(?:a|an|the|type|interface|default)$/.test(m[2]!)) continue
    aliases.set(m[1]!, m[2]!)
  }
  return { files, entry, source, names, types, aliases, pair, excluded, inferred }
}

// Never suggest a path that would resolve to a different same-stem file.
// This host can only read the existing bounded in-memory index.
function specifier(p: Project, entry: TS.SourceFile, file: string) {
  const { ts, host } = p
  const path = posix.relative(posix.dirname(entry.fileName), file)
  const base = (path.startsWith('../') ? '' : './') + path.replace(/(?:\.d)?\.[cm]?[jt]sx?$/i, '')
  const js = /\.m[tj]s$/.test(file) ? '.mjs' : /\.c[tj]s$/.test(file) ? '.cjs' : '.js'
  const explicit =
    js !== '.js' ||
    /\.[cm]?js$/.test(entry.fileName) ||
    entry.statements.some(
      (s) =>
        (ts.isExportDeclaration(s) || ts.isImportDeclaration(s)) &&
        s.moduleSpecifier &&
        ts.isStringLiteral(s.moduleSpecifier) &&
        /\.[cm]?js$/.test(s.moduleSpecifier.text),
    )
  for (const suffix of explicit ? [js, ''] : ['', js]) {
    const spec = base + suffix
    if (
      ts.resolveModuleName(spec, entry.fileName, host.getCompilationSettings(), host).resolvedModule
        ?.resolvedFileName === file
    )
      return spec
  }
  return undefined
}

function review(
  p: Project,
  task: NonNullable<ReturnType<typeof request>>,
  changed: ReadonlySet<string>,
) {
  const program = p.service.getProgram()
  if (!program) return
  const { ts } = p
  const checker = program.getTypeChecker()
  const resolve = (symbol: TS.Symbol) =>
    symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol
  const modules = task.files
    .map((file) => program.getSourceFile(file))
    .filter((s) => s !== undefined)
  const entries = modules.filter(
    (s) =>
      !task.excluded.has(s.fileName) &&
      (task.entry
        ? s.fileName === task.entry
        : s.statements.some((node) => ts.isExportDeclaration(node) && node.moduleSpecifier)),
  )
  const entry = entries[0]
  if (!entry || entries.length !== 1) return
  function exportsOf(source: TS.SourceFile) {
    const module = checker.getSymbolAtLocation(source)
    return module ? checker.getExportsOfModule(module) : []
  }
  const origins = new Map<string, { file: string; target: TS.Symbol } | null>()
  for (const source of modules) {
    if (source === entry || (task.source && source.fileName !== task.source)) continue
    // Incidental mentions in caller instructions don't request exports from untouched inputs.
    if (task.inferred && !task.source && task.excluded.has(source.fileName)) continue
    for (const symbol of exportsOf(source)) {
      const { name } = symbol
      if (name === 'default' || (!task.names.has(name) && !task.pair)) continue
      const target = resolve(symbol)
      if (!target.declarations?.length) continue
      if (!task.names.has(name) && target.flags & ts.SymbolFlags.Value) continue
      const prior = origins.get(name)
      if (prior === undefined) origins.set(name, { file: source.fileName, target })
      else if (prior?.target !== target) origins.set(name, null)
      else if (changed.has(source.fileName)) prior.file = source.fileName
    }
  }
  const named = [...origins.keys()].some((name) => task.names.has(name))
  if (!named && (!task.pair || origins.size !== 2 || [...origins.values()].includes(null))) return
  const exported = new Map(exportsOf(entry).map((s) => [s.name, resolve(s)]))
  const bindings = new Set(exported.values())
  for (const [name, origin] of origins) {
    if (named && !task.names.has(name)) continue
    if (!origin || (!changed.has(origin.file) && !changed.has(entry.fileName))) continue
    const { file, target } = origin
    const alias = task.aliases.get(name)
    const desired = alias ?? name
    const bound = exported.get(desired)
    if (bound ? bound === target || !bound.declarations?.length : !alias && bindings.has(target))
      continue
    const typeOnly = task.types.has(name) || !(target.flags & ts.SymbolFlags.Value)
    if (typeOnly && /\.[cm]?jsx?$/.test(entry.fileName)) continue
    const path = specifier(p, entry, file)
    const clause = alias ? name + ' as ' + alias : name
    const note = bound
      ? ' exports ' + desired + ' from a different declaration, not '
      : ' does not export ' + desired + ' from '
    return (
      'Public API: ' +
      display(entry.fileName) +
      note +
      display(file) +
      '.' +
      (path
        ? ' Check: export ' + (typeOnly ? 'type ' : '') + '{ ' + clause + " } from '" + path + "'"
        : ' Check the requested re-export.')
    )
  }
  return undefined
}

// Advisory only, once per original request. Never discover additional files.
export function entryReview(ctx: Context, sourceName: (path: string) => string) {
  const active = new WeakMap<AbortSignal, NonNullable<ReturnType<typeof request>>>()
  ctx.on('agent/open', (signal, { prompt, attachments, mask }) => {
    if (attachments) return
    const task = request(mask(prompt.slice(0, 16000)), sourceName)
    if (task) active.set(signal, task)
  })
  const clear = (signal: AbortSignal) => {
    active.delete(signal)
  }
  ctx.on('agent/steer', clear)
  ctx.on('agent/finish', clear)
  return (p: Project, signal: AbortSignal, changed: ReadonlySet<string>) => {
    const task = active.get(signal)
    if (!task || p.partial || !task.files.some((file) => changed.has(file))) return
    const note = review(p, task, changed)
    if (note) clear(signal)
    return note
  }
}
