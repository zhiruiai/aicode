import { posix } from 'node:path'
import { clip } from '../../shared.ts'
import { readText, resolvePath } from '../workspace/files.ts'
import { diagnosticText, type CodeWorkspace } from './project.ts'

export const isPage = (path: string) => /\.html?$/i.test(path)

// Static hints only. Skip raw text, templates and non-JS data blocks. Never
// execute a script or fetch a URL, even for an explicit diagnostics request.
function inspect(html: string) {
  const tags = /<!--.*?(?:-->|$)|<([a-z][\w:-]*)(?=[\s/>])((?:[^<>"']|"[^"]*"|'[^']*')*)>/gis
  const assets = new Set<string>()
  const scripts: { text: string; offset: number }[] = []
  const issues: string[] = []
  let base = false
  let viewport = false
  let page = false
  for (let tag; (tag = tags.exec(html));) {
    const name = tag[1]?.toLowerCase()
    if (!name) continue
    if (name === 'html') page = true
    if (name === 'base') base = true
    let body = ''
    const offset = tags.lastIndex
    if (/^(script|style|template|textarea|title|noscript)$/.test(name)) {
      const end = new RegExp('</' + name + '\\s*>', 'ig')
      end.lastIndex = offset
      const close = end.exec(html)
      if (!close) {
        issues.push('missing </' + name + '>')
        break
      }
      tags.lastIndex = end.lastIndex
      if (name === 'script') body = html.slice(offset, close.index)
    }
    if (name !== 'script' && name !== 'link' && name !== 'meta') continue
    const attrs = new Map<string, string>()
    for (const [, key, double, single, bare] of tag[2]!.matchAll(
      /\s([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>]+))/g,
    ))
      attrs.set(key!.toLowerCase(), (double ?? single ?? bare!).trim())
    if (name === 'meta') {
      if (attrs.get('name')?.toLowerCase() === 'viewport') viewport = true
      continue
    }
    if (name === 'link' && !attrs.get('rel')?.toLowerCase().split(/\s+/).includes('stylesheet'))
      continue
    if (
      name === 'script' &&
      !/^(?:module|(?:text|application)\/javascript)?$/i.test(attrs.get('type') ?? '')
    )
      continue
    const url = attrs.get(name === 'script' ? 'src' : 'href')?.split(/[?#]/, 1)[0]
    if (
      url &&
      url.length <= 256 &&
      assets.size < 16 &&
      !url.split('/').includes('..') &&
      /^(?:\.\/)?[\w.-]+(?:\/[\w.-]+)*\.(?:m?js|css)$/i.test(url)
    )
      assets.add(url)
    if (!attrs.has('src') && body.trim() && scripts.length < 8) scripts.push({ text: body, offset })
  }
  if (base) assets.clear()
  if (page && !viewport) issues.push('no mobile viewport meta')
  return { scripts, assets, issues }
}

export async function pageDiagnostics(
  { root, getProject }: CodeWorkspace,
  path: string,
  signal: AbortSignal,
  limit = 6,
) {
  try {
    const file = await resolvePath(root, path, signal)
    const { content } = await readText(file, signal, undefined, 256 * 1024)
    const { scripts, assets, issues } = inspect(content)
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
    const dir = posix.dirname(path.replaceAll('\\', '/'))
    let pending = false
    for (const url of assets) {
      if (issues.length >= limit) break
      try {
        await resolvePath(root, posix.join(dir, url), signal)
      } catch (error) {
        signal.throwIfAborted()
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          pending = true
          issues.push('missing local file ' + clip(url, 160))
        } else issues.push('unchecked local asset')
      }
    }
    const summary =
      issues.slice(0, limit).join('; ') ||
      'checked ' + scripts.length + ' inline scripts and ' + assets.size + ' local references'
    return { text: 'Static HTML ' + path + ': ' + summary, pending }
  } catch {
    signal.throwIfAborted()
    return { text: 'Static HTML check unavailable for ' + path, pending: false }
  }
}
