import { posix } from 'node:path'
import { readText, resolvePath } from '../workspace/files.ts'

// Shared by the editor and browser preflight. Only flag unambiguous local
// references. Leave conditional resources and larger pages to the browser.
export async function inspectPage(root: string, path: string, signal: AbortSignal) {
  const file = await resolvePath(root, path, signal)
  const pageText = await readText(file, signal, undefined, 256 * 1024).catch(() => undefined)
  signal.throwIfAborted()
  if (!pageText) return
  const html = pageText.content
  // Keep the opening name on a failed attribute scan. Otherwise an unclosed
  // src quote silently drops the script from both checks and the asset count.
  const tags =
    /<!--.*?(?:-->|$)|<([a-z][\w:-]*|\/)(?=[\s/>])(?:((?:[^<>"']|"[^"]*"|'[^']*')*)>)?/gis
  const assets = new Set<string>()
  const ids = new Set<string>()
  const scripts: { text: string; offset: number }[] = []
  const issues: string[] = []
  let base = false
  let viewport = false
  let page = false
  for (let tag; (tag = tags.exec(html));) {
    const name = tag[1]?.toLowerCase()
    if (!name) continue
    if (tag[2] === undefined || name === '/') {
      if (issues.length >= 6) continue
      const line = html.slice(0, tag.index).split('\n').length
      const label = name === '/' ? 'closing tag' : '<' + name.slice(0, 32) + '>'
      issues.push('line ' + line + ' malformed ' + label)
      continue
    }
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
    const resource = name === 'script' || name === 'link'
    if (!resource && name !== 'meta' && !/\sid\s*=/i.test(tag[2])) continue
    const attrs = new Map<string, string>()
    for (const [, key, double, single, bare] of tag[2].matchAll(
      /\s([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>]+))/g,
    ))
      attrs.set(key!.toLowerCase(), (double ?? single ?? bare!).trim())
    const id = attrs.get('id')
    // Reserve diagnostic space for script errors and missing assets.
    if (id && !issues.length) {
      if (ids.has(id)) issues.push('duplicate id ' + JSON.stringify(id.slice(0, 80)))
      ids.add(id)
    }
    if (name === 'meta') {
      if (attrs.get('name')?.toLowerCase() === 'viewport') viewport = true
      continue
    }
    if (!resource) continue
    if (
      name === 'link' &&
      (attrs.get('rel')?.toLowerCase() !== 'stylesheet' || /\s(?:media|disabled)\b/i.test(tag[2]))
    )
      continue
    if (
      name === 'script' &&
      (/\snomodule\b/i.test(tag[2]) ||
        !/^(?:module|(?:text|application)\/javascript)?$/i.test(attrs.get('type') ?? ''))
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
  const dir = posix.dirname(path.replaceAll('\\', '/'))
  const missing: string[] = []
  for (const url of assets) {
    try {
      await resolvePath(root, posix.join(dir, url), signal)
    } catch (error) {
      signal.throwIfAborted()
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') missing.push(url)
      else issues.push('unchecked local asset')
    }
  }
  return { content: html, scripts, assets, issues, missing }
}
