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
  const styles: [number, number][] = []
  const issues: string[] = []
  let base = false
  let viewport = false
  let page = false
  let standalone = true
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
      if (name === 'style') styles.push([offset, close.index])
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
    if (name === 'script' ? attrs.has('src') : attrs.get('rel')?.toLowerCase() === 'stylesheet')
      standalone = false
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
    if (!attrs.has('src') && body.trim()) {
      if (scripts.length < 8) scripts.push({ text: body, offset })
      else standalone = false
    }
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
  standalone &&= page && !base && /<\/html\s*>\s*$/i.test(html)
  const review = standalone && !issues.length && styleReview(html, styles)
  if (review) issues.push(review)
  return { content: html, stat: pageText.stat, scripts, assets, issues, missing, standalone }
}

function styleReview(html: string, styles: [number, number][]) {
  const classes = new Set<string>()
  for (const [from, to] of styles) {
    const css = html.slice(from, to)
    // Reserve review for a stroke plus tight tracking and over 20% horizontal compression.
    if (/text-stroke/i.test(css)) {
      const rules = css.replace(/\/\*[\s\S]*?(?:\*\/|$)/g, '').split(/[{}]/)
      for (const rule of rules) {
        if (
          /\btext-stroke(?:-width)?\s*:\s*(?:[1-9]|0?\.0*[1-9])/i.test(rule) &&
          /\bletter-spacing\s*:\s*-(?:[1-9]|0?\.0*[1-9])/i.test(rule) &&
          /\bscaleX\(\s*0?\.[0-7]/i.test(rule)
        )
          return 'Check legibility: squeezed, tightly spaced letters with strokes may merge. Try normal weight and spacing without the stroke.'
      }
    }
    for (const [, name] of css.matchAll(/(?:^|[{},>+~\s])\.([a-z_][\w-]{0,63})(?=[:.[])/gi))
      classes.add(name!)
  }
  // A state selector needs its base class. Count references in markup and JS.
  let start = 0
  for (const [from, to] of [...styles, [html.length, html.length] as const]) {
    if (!classes.size) return
    for (const [word] of html.slice(start, from).matchAll(/[\w-]+/g)) classes.delete(word)
    start = to
  }
  const unused = classes.values().next().value
  return unused && 'Check .' + unused + ': styled states but no class reference outside CSS'
}
