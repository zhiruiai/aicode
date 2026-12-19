import { clip } from '../../shared.ts'
import { display, type Project } from './project.ts'
import { termsOf } from './catalog.ts'

// Keep only the top lines. One slot per hit, even for repeated identifiers.
export function* retrieve(p: Project, query: string, limit: number, file?: string) {
  const phrase = query.toLowerCase()
  const terms = termsOf(query)
  const joined = terms.join('')
  const program = p.service.getProgram()
  const boosts = new Map<string, number>()
  for (const term of terms) {
    for (const item of p.service.getNavigateToItems(term, 128, file, false, true)) {
      const source = program?.getSourceFile(item.fileName)
      if (!source || item.kind === p.ts.ScriptElementKind.alias) continue
      const line = source.getLineAndCharacterOfPosition(item.textSpan.start).line
      const key = item.fileName + ':' + line
      const weight = item.name.toLowerCase() === joined ? 8 : item.matchKind === 'exact' ? 3 : 2
      boosts.set(key, Math.max(boosts.get(key) ?? 0, weight))
    }
  }
  const best: { score: number; text: string }[] = []
  for (const name of file ? [file] : p.files.keys()) {
    const source = program?.getSourceFile(name)
    if (!source) continue
    const starts = source.getLineStarts()
    const path = display(name).toLowerCase()
    const contextual = terms.filter((term) => path.includes(term)).length
    for (const [i, offset] of starts.entries()) {
      const line = source.text.slice(offset, starts[i + 1]).toLowerCase()
      if (!line.trim()) continue
      let score = boosts.get(name + ':' + i) ?? 0
      for (const term of terms) if (line.includes(term)) score += 3
      if (!score) continue
      score += contextual
      if (line.includes(phrase)) score++
      if (best.length === limit && score <= (best.at(-1)?.score ?? 0)) continue
      const text =
        display(name) +
        ':' +
        (i + 1) +
        ' ' +
        clip(source.text.slice(offset, starts[i + 3]).trim(), 360)
      best.push({ score, text })
      best.sort((a, b) => b.score - a.score)
      if (best.length > limit) best.pop()
    }
  }
  for (const hit of best) yield hit.text
}
