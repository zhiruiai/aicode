import { relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ImageAttachment } from '../../contracts.ts'
import { clip } from '../../shared.ts'
import { inspectPage } from './html.ts'
import { diagnosticText, type CodeWorkspace } from './project.ts'

declare module 'cordis' {
  interface Events {
    'code/preview'(
      path: string,
      html: string,
      signal: AbortSignal,
    ): Promise<
      | {
          note: string
          images: ImageAttachment[]
          passed?: boolean
          deliver?: boolean
          receipt?: string
          repair?: boolean
        }
      | undefined
    >
  }
}

export const isPage = (path: string) => /\.html?$/i.test(path)

// Forward numeric findings from the bundled verifier, never free-form stdout.
export function previewAdvice([program, script]: readonly string[]) {
  const preview = fileURLToPath(
    new URL('../../../extensions/preview/src/verify.ts', import.meta.url),
  )
  if (
    !program ||
    (program !== 'node' && relative(process.execPath, program)) ||
    !script ||
    relative(preview, script)
  )
    return
  return previewNotes
}

export function previewNotes(output: string) {
  const pairs: string[] = []
  for (const [, fg, bg, ratio] of output.matchAll(
    /^AICODE_CONTRAST (#[a-f0-9]{6}) (#[a-f0-9]{6}) ([1-4]\.\d\d)$/gm,
  )) {
    if (Number(ratio) < 4.5) pairs.push(fg + ' on ' + bg + ' (' + ratio + ':1)')
    if (pairs.length === 2) break
  }
  const notes = []
  if (pairs.length)
    notes.push('Button or placeholder contrast below 4.5:1 (advisory): ' + pairs.join(', '))
  const width = /^AICODE_HEADING (320|1280)$/m.exec(output)?.[1]
  if (width)
    notes.push(
      `Very short last line in h1 at ${width}px (advisory). Consider text-wrap:balance or wrapping its siblings.`,
    )
  if (/^AICODE_LABEL (320|1280)$/m.test(output))
    notes.push('A field relies on its placeholder. Add a persistent label (advisory).')
  if (/^AICODE_DISABLED (320|1280)$/m.test(output))
    notes.push(
      'A button kept its colors and opacity when disabled. Check its state is obvious without hovering (advisory).',
    )
  const clipped = /^AICODE_PLACEHOLDER (320|1280)$/m.exec(output)?.[1]
  if (clipped)
    notes.push(
      `Placeholder may be clipped at ${clipped}px. Shorten it or widen the input (advisory).`,
    )
  const overlap = /^AICODE_OVERLAP (\d{1,4},\d{1,4}) (320|1280)$/m.exec(output)
  if (overlap)
    notes.push(
      `A label may be covered at (${overlap[1]}) in the ${overlap[2]}px viewport. Check spacing and drawing order (advisory).`,
    )
  const stretch = /^AICODE_STRETCH (\d{1,2}\.\d) (320|1280)$/m.exec(output)
  if (stretch)
    notes.push(
      `Uneven scaling (×${stretch[1]}) at ${stretch[2]}px. Check circles, text and canvas proportions (advisory).`,
    )
  return notes.join('\n') || undefined
}

export async function pageDiagnostics(
  { root, getProject }: CodeWorkspace,
  path: string,
  signal: AbortSignal,
  limit = 6,
) {
  const unavailable = {
    text: 'Static HTML check unavailable for ' + path,
    pending: false,
    checked: false,
    standalone: undefined,
    scripts: undefined,
    review: undefined,
  }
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
    return {
      text: 'Static HTML ' + path + ': ' + summary,
      pending: missing.length > 0,
      checked: !issues.length,
      standalone: page.standalone ? content : undefined,
      scripts,
      review:
        page.standalone && scripts.length && /<(?:svg|canvas)\b/i.test(content)
          ? 'Static checks cannot verify drawings. Review the saved code for scale at the limits, label overlap in changed states and phone readability. Fix concrete issues before finishing.'
          : undefined,
    }
  } catch {
    signal.throwIfAborted()
    return unavailable
  }
}
