import type { Context } from 'cordis'
import { display, newDiagnostics, type Project } from './project.ts'

export interface Candidate {
  file: string
  version: string
  old: string
  replacement: string
  example: string
  /** A bounded root-relative type assertion for this specific observed discrepancy. */
  witness?: string
}

// Only propose a concrete edit when the failing consumer passes against
// the private copy. Never publish the change or clear the actual diagnostics.
function tryCandidate(p: Project, signal: AbortSignal, c: Candidate, source?: string) {
  const proof = source ?? c.witness
  if (p.contracts.has(c.file) || (!proof && !p.contracts.size)) return
  for (const [file, original] of p.contracts) if (p.files.get(file)?.text !== original) return
  const snapshot = p.files.get(c.file)
  if (!snapshot || snapshot.version !== c.version || !snapshot.text.includes(c.old)) return
  const text = snapshot.text.replace(c.old, () => c.replacement)
  // Inferred corrections can narrow a previously legal public type. Check
  // existing consumers too, or decline the hunk when coverage is uncertain.
  const includeConsumers = !!c.witness
  if (includeConsumers && (!p.complete || p.files.size > 64)) return
  using variant = p.probe(proof ?? 'export {}', signal, undefined, {
    file: c.file,
    text,
    mode: includeConsumers ? 'workspace' : undefined,
  })
  const { service, file } = variant
  if (!service.getProgram()?.getSourceFile(c.file)) return
  for (const name of [file, c.file, ...p.contracts.keys()])
    if (service.getSyntacticDiagnostics(name).length || service.getSemanticDiagnostics(name).length)
      return
  if (includeConsumers)
    for (const name of p.files.keys()) {
      if (name === c.file || p.contracts.has(name)) continue
      signal.throwIfAborted()
      const after = service.getSemanticDiagnostics(name)
      if (
        after.length &&
        !newDiagnostics(p.ts, p.service.getSemanticDiagnostics(name), after).next().done
      )
        return
    }
  const patch = { path: display(c.file), old: c.old, new: c.replacement }
  return (
    '\nCandidate passes ' +
    (source
      ? 'this probe'
      : p.contracts.size
        ? 'all public contracts'
        : 'the generated type checks') +
    ' in memory only. If consistent with requirements use edit ' +
    JSON.stringify(patch)
  )
}

export function candidateChecks(ctx: Context, getProject: () => Project) {
  const masks = new WeakMap<AbortSignal, (text: string) => string>()
  ctx.on('agent/open', (signal, { mask }) => {
    masks.set(signal, mask)
  })
  function visible(signal: AbortSignal, ...texts: string[]) {
    const tools = new Set(ctx.tools.specs().map((t) => t.name))
    if (!tools.has('edit') || !tools.has('read') || !tools.has('code')) return false
    const mask = masks.get(signal)
    return !mask || texts.every((text) => mask(text) === text)
  }
  function suggestion(signal: AbortSignal, candidate: Candidate, source?: string) {
    try {
      if (!visible(signal, candidate.old, candidate.replacement, candidate.example)) return ''
      const text = tryCandidate(getProject(), signal, candidate, source) ?? ''
      const mask = masks.get(signal)
      return mask && mask(text) !== text ? '' : text
    } catch {
      signal.throwIfAborted()
      return ''
    }
  }
  return { visible, suggestion }
}
