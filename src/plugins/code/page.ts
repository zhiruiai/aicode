import { clip } from '../../shared.ts'
import { inspectPage } from './html.ts'
import { diagnosticText, type CodeWorkspace } from './project.ts'

export const isPage = (path: string) => /\.html?$/i.test(path)

export async function pageDiagnostics(
  { root, getProject }: CodeWorkspace,
  path: string,
  signal: AbortSignal,
  limit = 6,
) {
  const unavailable = { text: 'Static HTML check unavailable for ' + path, pending: false }
  try {
    const page = await inspectPage(root, path, signal)
    if (!page) return unavailable
    const { content, scripts, assets, issues, missing } = page
    for (const { text, offset } of scripts) {
      signal.throwIfAborted()
      const { ts } = getProject()
      const { diagnostics } = ts.transpileModule(text, {
        fileName: 'inline.js',
        compilerOptions: { allowJs: true, target: ts.ScriptTarget.ESNext },
        reportDiagnostics: true,
      })
      for (const error of diagnostics ?? []) {
        const line = content.slice(0, offset + (error.start ?? 0)).split('\n').length
        issues.push('line ' + line + ' ' + clip(diagnosticText(ts, error), 160))
        if (issues.length >= limit) break
      }
      if (issues.length >= limit) break
    }
    for (const url of missing) issues.push('missing local file ' + clip(url, 160))
    const summary =
      issues.slice(0, limit).join('; ') ||
      'checked ' + scripts.length + ' inline scripts and ' + assets.size + ' local references'
    return { text: 'Static HTML ' + path + ': ' + summary, pending: missing.length > 0 }
  } catch {
    signal.throwIfAborted()
    return unavailable
  }
}
