import { extname } from 'node:path'
import type { Browser, CDPSession, Locator, Page } from 'playwright-core'
import type { ImageAttachment, Plugin } from '../../../dist/index.js'
import type {} from '../../../dist/plugins/workspace/focus.js'
import { inspectPage } from '../../../dist/plugins/code/html.js'
import { previewNotes } from '../../../dist/plugins/code/page.js'
import {
  contentVersion,
  identity,
  readBytes,
  resolvePath,
  snapshot,
} from '../../../dist/plugins/workspace/files.js'

const origin = 'https://aicode.invalid'
const types: Record<string, string> = {
  '.html': 'text/html',
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
}

// Runs in the page. Only return short identifiers, geometry and solid colors.
async function layout(listeners?: (target: EventTarget) => object, pair?: readonly string[]) {
  await document.fonts.ready
  await new Promise(requestAnimationFrame)
  const root = document.documentElement
  const viewport = root.clientWidth
  const content = root.scrollWidth
  const outside = new Map<string, string>()
  let container = ''
  const issues = new Set<string>()
  const colors = new Set<string>()
  const buttons: [string, boolean][] = []
  let shortHeading = false
  let placeholderOnly = false
  let clippedPlaceholder = false
  let overlap = ''
  let stretch = 1
  let sampled = 0
  let labels = 0
  const captions: HTMLElement[] = []
  let strokeSamples = 768
  const point = (x: number, y: number) => `${Math.round(x)},${Math.round(y)}`
  const range = document.createRange()
  let measure: CanvasRenderingContext2D | null | undefined
  function sampleInput(
    el: HTMLInputElement | HTMLTextAreaElement,
    style: CSSStyleDeclaration,
    text: CSSStyleDeclaration,
  ) {
    if (
      !el.labels?.length &&
      !el.title.trim() &&
      !el.ariaLabel?.trim() &&
      !el
        .getAttribute('aria-labelledby')
        ?.trim()
        .split(/\s+/)
        .some((id) => document.getElementById(id))
    )
      placeholderOnly = true
    if (
      clippedPlaceholder ||
      !(el instanceof HTMLInputElement) ||
      el.type !== 'text' ||
      el.placeholder.length > 256 ||
      style.writingMode !== 'horizontal-tb'
    )
      return
    if (text.textTransform !== 'none' || text.letterSpacing !== 'normal') return
    measure ??= document.createElement('canvas').getContext('2d')
    if (!measure) return
    measure.font =
      text.font || `${text.fontStyle} ${text.fontWeight} ${text.fontSize} ${text.fontFamily}`
    const space = el.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)
    clippedPlaceholder = measure.measureText(el.placeholder.trim()).width > space + 2
  }
  function sampleHeading(el: Element, style: CSSStyleDeclaration) {
    if (
      shortHeading ||
      style.writingMode !== 'horizontal-tb' ||
      style.whiteSpace !== 'normal' ||
      el.querySelector('br')
    )
      return
    const em = parseFloat(style.fontSize)
    range.selectNodeContents(el)
    // Inline spans and their text can produce overlapping fragments on the same line.
    const fragments = range.getClientRects()
    if (fragments.length > 64) return
    const rects = [...fragments].filter((r) => r.width && r.height)
    const last = rects.at(-1)
    if (!last || last.width > 1.5 * em) return
    const y = last.top + last.height / 2
    const tail = rects.filter((r) => r.top <= y && r.bottom >= y)
    const width = Math.max(...tail.map((r) => r.right)) - Math.min(...tail.map((r) => r.left))
    shortHeading = width <= 1.5 * em && rects.some((r) => r.bottom < y && r.width >= 2 * em)
  }
  // A hit at the button's center can miss its label, especially on maps.
  function sampleLabel(button: HTMLButtonElement) {
    if (button.childElementCount > 2) return
    const [label, extra] = [...button.children].filter((el) => el.ariaHidden !== 'true')
    if (extra) return
    const node = label ?? button
    if (
      node.childNodes.length !== 1 ||
      node.firstChild?.nodeType !== Node.TEXT_NODE ||
      !node.checkVisibility({ visibilityProperty: true, opacityProperty: true })
    )
      return
    range.selectNodeContents(node)
    const [rect, wrapped] = range.getClientRects()
    if (!rect || wrapped || rect.width < 8) return
    const { left, top, width, height } = rect
    const y = top + height / 2
    for (const x of [left + width * 0.15, left + width * 0.85]) {
      const hit = document.elementFromPoint(x, y)?.closest('button')
      if (hit && hit !== button && hit.parentElement === button.parentElement) return point(x, y)
    }
    return
  }
  function sampleText(el: Element, style: CSSStyleDeclaration) {
    let text = style
    if (el instanceof HTMLButtonElement) {
      if (el.childNodes.length !== 1 || el.firstChild?.nodeType !== Node.TEXT_NODE) return
      range.selectNodeContents(el)
      if (!range.getBoundingClientRect().width) return
    } else {
      if (!el.matches(':placeholder-shown') || !el.getAttribute('placeholder')?.trim()) return
      text = getComputedStyle(el, '::placeholder')
      if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement)
        sampleInput(el, style, text)
      if (
        text.opacity !== '1' ||
        text.backgroundImage !== 'none' ||
        text.backgroundColor !== 'rgba(0, 0, 0, 0)'
      )
        return
    }
    const pair = text.color + '|' + style.backgroundColor
    if (
      colors.size >= 32 ||
      colors.has(pair) ||
      !text.color.startsWith('rgb(') ||
      !style.backgroundColor.startsWith('rgb(') ||
      parseFloat(text.fontSize) > 18 ||
      style.backgroundImage !== 'none' ||
      style.backgroundClip === 'text' ||
      text.color !== text.webkitTextFillColor ||
      text.webkitTextStrokeWidth !== '0px' ||
      text.textShadow !== 'none' ||
      style.boxShadow.includes('inset') ||
      ['::before', '::after'].some((p) => getComputedStyle(el, p).content !== 'none')
    )
      return
    for (let node: Element | null = el; node; node = node.parentElement) {
      const s = getComputedStyle(node)
      if (
        s.opacity !== '1' ||
        s.mixBlendMode !== 'normal' ||
        s.filter !== 'none' ||
        s.transform !== 'none'
      )
        return
    }
    colors.add(pair)
  }
  const label = (el: Element) => {
    const suffix = el.id ? '#' + el.id : el.classList.length ? '.' + el.classList[0] : ''
    return (el.localName + suffix).slice(0, 64)
  }
  const size = (rect: DOMRect) => Math.round(rect.width) + '×' + Math.round(rect.height)
  // Ignore a badge or icon that only crosses the centre of the target.
  function covers(hit: Element, box: DOMRect) {
    return [0.25, 0.75].every((x) =>
      [0.25, 0.75].every((y) =>
        hit.contains(document.elementFromPoint(box.x + box.width * x, box.y + box.height * y)),
      ),
    )
  }
  // Check shared ancestors, document and window only once for delegated events.
  const handlers = new Map<Node | null, boolean>()
  const press = /^(click|dblclick|auxclick|contextmenu|tap|mouse|pointer|touch)/
  const handlesPress = (node: Node | null): boolean => {
    if (!listeners) return true
    const cached = handlers.get(node)
    if (cached !== undefined) return cached
    const active =
      Object.keys(listeners(node ?? window)).some((name) => press.test(name)) ||
      (node !== null && handlesPress(node.parentNode))
    handlers.set(node, active)
    return active
  }
  const elements = document.body.getElementsByTagName('*')
  const surfaces: string[] = []
  let wrapped: number[] | undefined
  let containerLabel = ''
  let paired = false
  if (pair) {
    const panels = pair.map((id) => document.querySelectorAll(`[id="${id}"]`))
    let parent = panels[0]?.[0]?.parentElement
    while (parent && !parent.contains(panels[1]?.[0] ?? null)) parent = parent.parentElement
    const [left, right] = panels.map((nodes, i) => {
      const side = i ? 'right' : 'left'
      const el = nodes[0]
      if (!el || nodes.length !== 1) {
        surfaces.push(side + ' missing or duplicate')
        return
      }
      const box = el.getBoundingClientRect()
      const visible = el.checkVisibility({ visibilityProperty: true, opacityProperty: true })
      const stack = document.elementsFromPoint(box.x + box.width / 2, box.y + box.height / 2)
      const hit = stack[0]
      const covered =
        hit &&
        stack.includes(el) &&
        !el.contains(hit) &&
        !hit.contains(el) &&
        covers(hit, box) &&
        opaque(hit)
      const status = !visible ? ' hidden' : covered ? ' covered' : ''
      surfaces.push(`${side}${status} ${size(box)} at ${point(box.x, box.y)}`)
      if (covered) return
      if (!visible || !box.width || !box.height || box.x < 0 || box.y < 0) return
      if (box.right > viewport || box.bottom > root.clientHeight) return
      return box
    })
    paired =
      !!left &&
      !!right &&
      left.right <= right.left &&
      Math.max(left.top, right.top) < Math.min(left.bottom, right.bottom)
    if (parent) {
      containerLabel = label(parent)
      const row = getComputedStyle(parent)
      const [a, b] = parent.children
      // The requested surfaces may be tiny inside two oversized flex items.
      if (
        !paired &&
        a &&
        b &&
        parent.childElementCount === 2 &&
        row.display.endsWith('flex') &&
        row.flexDirection === 'row' &&
        row.flexWrap === 'wrap'
      ) {
        const first = a.getBoundingClientRect()
        const second = b.getBoundingClientRect()
        if (second.top >= first.bottom)
          wrapped = [
            first.width,
            parseFloat(row.columnGap) || 0,
            second.width,
            parent.clientWidth - parseFloat(row.paddingLeft) - parseFloat(row.paddingRight),
          ].map(Math.round)
      }
    }
  }
  function opaque(hit: Element) {
    if (!(hit instanceof HTMLElement)) return false
    const style = getComputedStyle(hit)
    if (style.backgroundClip !== 'border-box' || !style.backgroundColor.startsWith('rgb('))
      return false
    for (let el: Element | null = hit; el; el = el.parentElement) {
      const css = getComputedStyle(el)
      if (
        css.opacity !== '1' ||
        css.mixBlendMode !== 'normal' ||
        css.maskImage !== 'none' ||
        css.filter !== 'none'
      )
        return false
    }
    return true
  }
  inspect: for (let i = 0; i < Math.min(2048, elements.length) && issues.size < 6; i++) {
    const el = elements[i]!
    if (
      !pair &&
      viewport >= 900 &&
      surfaces.length < 4 &&
      el.matches('canvas,svg,[role=grid],[role=application]')
    ) {
      const box = el.getBoundingClientRect()
      if (Math.min(box.width, box.height) >= 100 && el.checkVisibility()) {
        surfaces.push(`${el.localName} ${size(box)} at ${point(box.x, box.y)}`)
        if (box.top >= root.clientHeight && !containerLabel) {
          for (let child = el; child.parentElement; child = child.parentElement) {
            const parent = child.parentElement
            const style = getComputedStyle(parent)
            if (
              style.display.endsWith('flex') &&
              style.flexWrap === 'wrap' &&
              parent.firstElementChild!.getBoundingClientRect().bottom <=
                child.getBoundingClientRect().top
            ) {
              containerLabel = label(parent)
              break
            }
          }
        }
      }
    }
    const bounds =
      content > viewport && !container && outside.size < 4 ? el.getBoundingClientRect() : undefined
    if (bounds && bounds.right > viewport) {
      const name = label(el)
      outside.set(
        name,
        `${name} (${getComputedStyle(el).position}, x=${Math.round(bounds.left)}..${Math.round(bounds.right)}px)`,
      )
      // A single oversized track can push every sibling beyond the viewport.
      const parent = el.parentElement
      if (
        parent &&
        parent.scrollWidth > parent.clientWidth &&
        parent.getBoundingClientRect().right <= viewport
      ) {
        const { display, overflowX } = getComputedStyle(parent)
        if (overflowX === 'visible' && /^(inline-)?(grid|flex)$/.test(display))
          container =
            `${label(parent)} (${display}, ${parent.clientWidth}px wide, contents ${parent.scrollWidth}px). Check min-width:0 on its children` +
            (display.endsWith('grid') ? ' and minmax(0,1fr) tracks' : '')
      }
    }
    // Decorative background textures can intentionally stretch to fill the viewport.
    if (
      el instanceof SVGCircleElement ||
      (el instanceof HTMLCanvasElement &&
        (el.hasAttribute('role') || !(Number(getComputedStyle(el).zIndex) < 0)))
    ) {
      const box = el.getBoundingClientRect()
      if (box.width >= 8 && box.height >= 8 && el.checkVisibility()) {
        const shape = el instanceof HTMLCanvasElement ? el.width / el.height : 1
        const ratio = box.width / box.height / shape
        if (ratio > 0 && Number.isFinite(ratio)) stretch = Math.max(stretch, ratio, 1 / ratio)
      }
    }
    if (
      !overlap &&
      captions.length < 48 &&
      el instanceof HTMLElement &&
      el.childNodes.length === 1 &&
      el.firstChild instanceof Text &&
      el.firstChild.length <= 48 &&
      el.offsetParent &&
      getComputedStyle(el.offsetParent).position === 'absolute' &&
      el.checkVisibility({ visibilityProperty: true, opacityProperty: true })
    ) {
      captions.push(el)
      // A positioned counter can cover one of the repeated marks it describes.
      if (
        getComputedStyle(el).position === 'absolute' &&
        el.parentElement instanceof HTMLButtonElement
      ) {
        const { left, top, width, height } = el.getBoundingClientRect()
        const x = left + width / 2
        for (const y of [top + height * 0.15, top + height * 0.85]) {
          const [face, under] = document.elementsFromPoint(x, y)
          if (
            face === el &&
            under instanceof HTMLElement &&
            !under.childNodes.length &&
            under.offsetParent === el.offsetParent &&
            under.parentElement!.childElementCount > 1 &&
            getComputedStyle(under).position === 'absolute'
          )
            overlap = point(x, y)
        }
      }
    }
    // Hit testing ignores pointer-transparent line art. Sample actual strokes in
    // drawing coordinates only where a later overlay crosses a sibling caption.
    if (
      !overlap &&
      strokeSamples > 0 &&
      captions.length &&
      el instanceof SVGGeometryElement &&
      el.ownerSVGElement &&
      getComputedStyle(el.ownerSVGElement).position === 'absolute' &&
      getComputedStyle(el).stroke !== 'none' &&
      getComputedStyle(el).strokeOpacity !== '0' &&
      el.checkVisibility({ visibilityProperty: true, opacityProperty: true })
    ) {
      const matrix = el.getScreenCTM()
      if (!matrix || !(matrix.a * matrix.d - matrix.b * matrix.c)) continue
      const inverse = matrix.inverse()
      sample: for (const caption of captions) {
        if (caption.offsetParent?.parentElement !== el.ownerSVGElement.parentElement) continue
        range.selectNodeContents(caption)
        const { left, top, width, height } = range.getBoundingClientRect()
        for (const y of [top + height * 0.4, top + height * 0.6]) {
          for (let i = 1; i < 20; i++) {
            const x = left + (width * i) / 20
            if (strokeSamples-- <= 0) break sample
            if (el.isPointInStroke(new DOMPoint(x, y).matrixTransform(inverse))) {
              overlap = point(x, y)
              break sample
            }
          }
        }
      }
    }
    if (!overlap && el instanceof SVGTextElement && labels++ < 32) {
      const { left, top, width, height } = el.getBoundingClientRect()
      const x = left + width / 2
      let visible = false,
        covered = ''
      for (const y of [top + height * 0.3, top + height * 0.7]) {
        const stack = document.elementsFromPoint(x, y)
        if (stack[0] === el) visible = true
        else if (
          (stack[0] instanceof SVGGeometryElement || stack[0] instanceof SVGUseElement) &&
          stack.includes(el)
        )
          covered = point(x, y)
      }
      if (visible) overlap = covered
    }
    const hidden =
      el.hasAttribute('hidden') ||
      (el instanceof SVGElement && Object.getOwnPropertyDescriptor(el, 'hidden')?.value === true)
    const target = el.matches('img,button,input[type=submit],input[type=button],[role=button]')
    if (!hidden && !target && !el.matches('h1,:placeholder-shown')) continue
    if (!el.checkVisibility({ visibilityProperty: true, opacityProperty: true })) continue
    const rect = bounds ?? el.getBoundingClientRect()
    const { left, top, width, height } = rect
    const box = `${label(el)} ${size(rect)} at ${Math.round(left)},${Math.round(top)}`
    // CSS may override the HTML hidden state. SVG elements do not implement
    // HTMLElement.hidden, so assigning it may also leave an icon visible.
    if (hidden) {
      if (
        !el.matches('[hidden="until-found" i]') &&
        width > 0 &&
        height > 0 &&
        left < viewport &&
        top < root.clientHeight &&
        rect.right > 0 &&
        rect.bottom > 0
      )
        issues.add(
          'Visible despite hidden · ' +
            box +
            (el instanceof SVGElement
              ? ' · SVG needs CSS for [hidden] and toggleAttribute("hidden", value) for state changes.'
              : ''),
        )
      continue
    }
    if (el.closest('[hidden],[inert],[aria-hidden=true]')) continue
    if (el instanceof HTMLImageElement) {
      if (el.loading !== 'lazy' && el.currentSrc && el.complete && !el.naturalWidth)
        issues.add('Broken image · ' + box)
      continue
    }
    const style = getComputedStyle(el)
    if (
      el instanceof HTMLButtonElement &&
      el.id &&
      height <= 80 &&
      buttons.length < 32 &&
      style.backgroundImage === 'none'
    ) {
      const key = JSON.stringify([
        el.id,
        el.ariaPressed,
        style.color,
        style.backgroundColor,
        style.opacity,
        style.filter,
        style.textDecorationLine,
      ])
      if (key.length <= 256) buttons.push([key, el.matches(':disabled')])
    }
    if (
      !overlap &&
      el instanceof HTMLButtonElement &&
      top < root.clientHeight &&
      rect.bottom > 0 &&
      sampled++ < 32
    )
      overlap = sampleLabel(el) ?? ''
    if (
      el.matches(':disabled,[aria-disabled=true],[tabindex="-1"]') ||
      style.pointerEvents === 'none' ||
      style.transform !== 'none'
    )
      continue
    const x = left + width / 2,
      y = top + height / 2
    if (width < 2 || height < 2 || y < 0 || y >= root.clientHeight) continue
    const hit = document.elementFromPoint(x, y)
    if (hit && el.contains(hit)) {
      try {
        if (el.localName === 'h1') sampleHeading(el, style)
        else sampleText(el, style)
      } catch {
        // Optional typography checks must never block a working page.
      }
      if (!(el instanceof HTMLButtonElement)) continue
      if (
        !el.labels?.length &&
        Math.min(width, height) < 8 &&
        [-4, 4].every(
          (d) =>
            !el.contains(
              width < height
                ? document.elementFromPoint(x + d, y)
                : document.elementFromPoint(x, y + d),
            ),
        )
      )
        issues.add('Tiny hit area · ' + box)
      if (
        !el.form &&
        !el.closest('form,label,a[href],summary,select,[popovertarget],[commandfor],[command]') &&
        !handlesPress(hit)
      )
        issues.add('No click handler · ' + box)
      continue
    }
    if (
      !target ||
      width < 8 ||
      height < 8 ||
      hit?.closest('label')?.control === el ||
      hit?.closest(':modal,:popover-open,[aria-modal=true],[role=dialog],[role=alertdialog]')
    )
      continue

    // Off-centre children of a scrollable pane can be brought into view.
    for (let parent = el.parentElement; parent; parent = parent.parentElement) {
      const style = getComputedStyle(parent)
      if (style.transform !== 'none') continue inspect
      const rect = parent.getBoundingClientRect()
      const edge =
        x < rect.left || x >= rect.right
          ? style.overflowX
          : y < rect.top || y >= rect.bottom
            ? style.overflowY
            : ''
      if (edge === 'auto' || edge === 'scroll') continue inspect
      if (edge === 'hidden' || edge === 'clip') {
        issues.add(`Clipped · ${box} by ${label(parent)} ${size(rect)}`)
        continue inspect
      }
    }
    if (content <= viewport && (rect.right <= 0 || left >= viewport))
      issues.add('Offscreen · ' + box)
    if (!hit || hit.contains(el)) continue
    if (covers(hit, rect)) issues.add('Covered · ' + box + ' by ' + label(hit))
  }
  const result = [...issues]
  if (content > viewport)
    result.unshift(
      `Horizontal overflow · content ${content}px exceeds viewport ${viewport}px` +
        (outside.size ? ' · inspect ' + (container || [...outside.values()].join(', ')) : ''),
    )
  return {
    issues: result,
    surfaces,
    paired,
    wrapped,
    containerLabel,
    colors: [...colors],
    buttons,
    shortHeading,
    placeholderOnly,
    clippedPlaceholder,
    stretch,
    overlap,
  }
}

// The page can choose its own identifiers. Use them only to look up candidate
// rules in the saved document. Only report positions and simple pixel widths.
function styleLocations(html: string, issue: string) {
  const element = / · (?:inspect |(?!content ))([a-z][\w-]*)([.#][\w-]+)? /.exec(issue)
  if (!element) return ''
  const token = element[2] ?? element[1]!
  const locations: string[] = []
  styles: for (const style of html.matchAll(/<style\b[^>]*>[^<]*<\/style\s*>/gi)) {
    for (const rule of style[0].matchAll(/(?:^|[{}])[^{}]+(?=\{)/g)) {
      const match = [...rule[0].matchAll(/[.#]?[\w-]+/g)].find((m) => m[0] === token)
      if (!match) continue
      const before = html.slice(0, style.index + rule.index + match.index)
      const position = before.split('\n').length + ':' + (before.length - before.lastIndexOf('\n'))
      const start = rule.index + rule[0].length
      const body = style[0].slice(start, start + 512).split('}', 1)[0]
      const width = /[{;]\s*((?:min-)?width)\s*:\s*(\d{1,5})px\s*[;}]/.exec(body + '}')
      locations.push(position + (width ? ` (${width[1]} ${width[2]}px)` : ''))
      if (locations.length === 2) break styles
    }
  }
  return locations.length ? ' · candidate CSS at ' + locations.join(', ') : ''
}

// Compute the ratio outside the page. Only opaque, byte-valued sRGB is accepted.
function color(css: string) {
  const match = /^rgb\((\d{1,3}), (\d{1,3}), (\d{1,3})\)$/.exec(css)
  if (!match) return
  const rgb = match.slice(1).map(Number)
  if (rgb.some((channel) => channel > 255)) return
  const linear = rgb.map((channel) => {
    const v = channel / 255
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
  })
  const luminance = 0.2126 * linear[0]! + 0.7152 * linear[1]! + 0.0722 * linear[2]!
  return { hex: '#' + Buffer.from(rgb).toString('hex'), luminance }
}

// Only use the first stack frame matching a document or script we served.
function pageError(error: Error, sources: Map<string, string>, record: (issue: string) => void) {
  const message = (error.name + ' · ' + error.message)
    .split(/[\r\n]/, 1)[0]!
    .replace(/(?:https?:\/\/|data:|blob:)\S+/gi, '[URL]')
  for (const frame of error.stack?.slice(0, 4096).split('\n', 16) ?? []) {
    const match = /^\s*at (?:[^()]+ \()?(https:\/\/\S+):(\d{1,8}):(\d{1,8})\)?$/.exec(frame)
    if (!match) continue
    const url = URL.parse(match[1]!)
    if (url?.origin !== origin) continue
    const path = sources.get(url.pathname)
    if (!path) continue
    // Use only a known exception class and coordinates within the served document.
    const kind = /^(Reference|Type|Syntax|Range)Error$/.test(error.name)
      ? error.name
      : 'Script error'
    record(kind + ' at line ' + match[2] + ', column ' + match[3])
    return `${path.slice(-128)}:${match[2]}:${match[3]} · ${message}`
  }
  return message
}

function parseStep(raw: string, cli = false) {
  const match =
    /^([\p{L}\p{N}_:.-]{1,80}(?:@[1-9]\d?,[1-9]\d?)?|\+[1-9]\d{0,6}|@reload(?==))(?:=([\p{L}\p{N}_:.-]{1,80})(?:=([^\p{Cc}\p{Zl}\p{Zp}]{1,160}))?)?$/u.exec(
      raw,
    )
  if (!cli && match?.[1] === '@reload') throw Error('Reload requires a trusted CLI preview')
  if (!match || (raw.startsWith('+') && Number(match[1]) > 3600000) || match[3]?.trim() === '')
    throw Error('Expected (buttonId|id@x,y|+ms)[=outputId[=expected text]]')
  return { action: match[1]!, output: match[2], expected: match[3]?.trim() }
}
type Step = ReturnType<typeof parseStep>
class StepError extends Error {}

// Compare inside the page. Never interpolate the expected or rendered text into the report.
function observeText({ output, expected }: Step) {
  const read = () => {
    const nodes = document.querySelectorAll(`[id="${output}"]`)
    const el = nodes[0]
    if (
      nodes.length === 1 &&
      el instanceof HTMLElement &&
      el.checkVisibility({ visibilityProperty: true, opacityProperty: true })
    )
      return el.innerText.trim()
    return
  }
  const before = expected ?? read()
  if (before === undefined) throw Error('Output unavailable')
  return {
    before,
    matches() {
      const after = read()
      return expected !== undefined ? after === expected : after !== undefined && after !== before
    },
  }
}

// A clipped button can share its bounding box with every other segment.
// Choose a point owned by this button; Playwright still checks actionability.
async function activate(button: Locator, touch: boolean, timeout = 2000, point?: string) {
  // Normal controls already scroll and wait for actionability on click or tap.
  if (
    !point &&
    (await button.evaluate((el) => getComputedStyle(el).clipPath === 'none', undefined, {
      timeout,
    }))
  )
    return touch ? button.tap({ timeout }) : button.click({ timeout })
  await button.scrollIntoViewIfNeeded({ timeout })
  const position = await button.evaluate(
    (el, point) => {
      const box = el.getBoundingClientRect()
      if (point) {
        const [x, y] = point.split(',').map(Number)
        if (!box.width || !box.height) throw Error('Empty target')
        return {
          x: (box.width * x!) / 100 - el.clientLeft,
          y: (box.height * y!) / 100 - el.clientTop,
        }
      }
      const hits = (x: number, y: number) =>
        el.contains(document.elementFromPoint(box.left + x, box.top + y))
      if (hits(box.width / 2, box.height / 2)) return
      for (let i = 1; i < 10; i++) {
        for (let j = 1; j < 10; j++) {
          const x = (box.width * i) / 10,
            y = (box.height * j) / 10
          if (hits(x, y) && hits(x - 2, y - 2) && hits(x + 2, y + 2))
            return { x: x - el.clientLeft, y: y - el.clientTop }
        }
      }
      return
    },
    point,
    { timeout },
  )
  if (touch) await button.tap({ timeout, position })
  else await button.click({ timeout, position })
}

async function press(page: Page, action: string, touch: boolean, early: boolean) {
  const [id, point] = action.split('@')
  const selector = point ? '' : ':is(button,input[type=button],input[type=submit],[role=button])'
  const button = page.locator(`${selector}[id="${id}"]`)
  // A preflight is a snapshot. Only the saved page must wait for delayed controls.
  if (early && !(await button.isVisible().catch(() => false)))
    throw new StepError('No unique visible target (provisional)')
  // Playwright call logs can include DOM excerpts and form values.
  try {
    await activate(button, touch, early ? 250 : 2000, point)
  } catch (error) {
    const wait = early ? ' after 250ms (provisional)' : ' within 2s'
    throw new StepError(
      error instanceof Error && error.name === 'TimeoutError'
        ? 'Target not actionable' + wait
        : 'Expected a unique, actionable target',
    )
  }
}

// Let Chromium run every due timer, then pause until the next explicit advance.
async function advance(session: CDPSession, budget: number) {
  await Promise.all([
    new Promise<void>((done, reject) => {
      session.once('Emulation.virtualTimeBudgetExpired', done)
      session.once('close', () => reject(Error('Clock advance interrupted')))
    }),
    session.send('Emulation.setVirtualTimePolicy', { policy: 'advance', budget }),
  ])
}

async function interact(
  page: Page,
  session: CDPSession,
  step: Step,
  touch: boolean,
  reload: () => Promise<void>,
  early = false,
) {
  const { action, output, expected } = step
  const observe = (input: Step) =>
    page.evaluateHandle(observeText, input).catch(() => {
      throw new StepError('Expected a unique visible output')
    })
  let check = output && (await observe(step))
  try {
    if (action === '@reload' && check) {
      // A handle belongs to its document. Carry only the assertion across the reload.
      const target = expected ?? (await check.evaluate((state) => state.before))
      await reload()
      check = await observe({ ...step, expected: target })
    } else if (action.startsWith('+')) await advance(session, Number(action))
    else await press(page, action, touch, early)
    if (check) {
      await page
        .waitForFunction((state) => state.matches(), check, { timeout: early ? 250 : 2000 })
        .catch(() => {
          const issue =
            action === '@reload'
              ? 'Expected text not restored after reload'
              : expected === undefined
                ? 'No visible text change'
                : 'Expected text not observed'
          throw new StepError(issue + (early ? ' after 250ms (provisional)' : ' within 2s'))
        })
    }
  } finally {
    if (check) await check.dispose().catch(() => {})
  }
}

interface Change {
  id: string
  step: number
  columns: number
  rows: number
}

// Compare actual pixels, including SVG and canvas. Decode outside the inspected
// document. Neither frame is attached to the request or written to disk.
async function region(page: Page, id: string) {
  const box = await page.locator(`[id="${id}"]`).boundingBox({ timeout: 1000 })
  if (!box || box.x < 0 || box.y < 0 || box.x + box.width > 1280 || box.y + box.height > 800)
    throw new StepError('Expected a visible desktop region')
  const clip = {
    x: Math.ceil(box.x),
    y: Math.ceil(box.y),
    width: Math.floor(box.width) - 1,
    height: Math.floor(box.height) - 1,
  }
  if (clip.width < 2 || clip.height < 2) throw new StepError('Desktop region too small')
  return (await page.screenshot({ clip, timeout: 2000, animations: 'disabled' })).toString('base64')
}

async function changedRegions(page: Page, change: Change, frames: string[]) {
  const decoder = await page.context().newPage()
  try {
    return await decoder.evaluate(
      async ({ columns, rows, frames }) => {
        const canvas = document.createElement('canvas')
        const ctx = canvas.getContext('2d')!
        const images = await Promise.all(
          frames.map((s) =>
            createImageBitmap(
              new Blob([Uint8Array.from(atob(s), (c) => c.charCodeAt(0))], { type: 'image/png' }),
            ),
          ),
        )
        const { width, height } = images[0]!
        if (images.some((i) => i.width !== width || i.height !== height)) return -1
        canvas.width = width
        canvas.height = height
        ctx.drawImage(images[0]!, 0, 0)
        ctx.globalCompositeOperation = 'difference'
        ctx.drawImage(images[1]!, 0, 0)
        const { data } = ctx.getImageData(0, 0, width, height)
        const hits = new Uint32Array(rows * columns)
        for (let i = 0; i < data.length; i += 4) {
          if (Math.max(data[i]!, data[i + 1]!, data[i + 2]!) < 32) continue
          const x = (i / 4) % width
          const y = Math.floor(i / 4 / width)
          hits[Math.floor((y * rows) / height) * columns + Math.floor((x * columns) / width)]!++
        }
        return hits.filter((n) => n >= 4).length
      },
      { columns: change.columns, rows: change.rows, frames },
    )
  } finally {
    await decoder.close()
  }
}

async function gridHint(page: Page, id: string) {
  const counts = await page.locator(`[id="${id}"]`).evaluate(
    (el) => {
      const style = getComputedStyle(el)
      if (!style.display.endsWith('grid')) return
      const tracks = (s: string) => s.match(/[\d.]+px\b/g)?.length ?? 0
      return [
        tracks(style.gridTemplateColumns),
        tracks(style.gridTemplateRows),
        el.childElementCount,
      ]
    },
    undefined,
    { timeout: 1000 },
  )
  if (
    !Array.isArray(counts) ||
    counts.length !== 3 ||
    !counts.every((n) => Number.isInteger(n) && n >= 0 && n < 1000000)
  )
    return ''
  return ` CSS grid renders ${counts[0]} columns × ${counts[1]} rows with ${counts[2]} children. Align track count, element creation and update indices together.`
}

const widths = [320, 1280]
type Blanks = Map<number, Promise<Page | undefined>>

interface Sample {
  html: string
  blanks?: Blanks
  rangeUndo?: string
  preflight?: boolean
  screenshots?: boolean
  interact?: boolean
  desktopPair?: readonly [string, string]
  desktopChange?: Change
}

// Let Chromium align endpoints to the step without touching the live control.
function rangeState(input: HTMLInputElement) {
  const copy = input.cloneNode() as HTMLInputElement
  copy.value = copy.min || '0'
  const home = copy.value
  copy.value = copy.max || '100'
  return { original: input.value, home, end: copy.value }
}

// Exercise the keyboard path independently of pointer handlers. Report only
// the control's ordinal, never values or text from the document.
async function checkRanges(page: Page, undoId: string, fail: (issue: string) => void) {
  const undo = page.locator(`button[id="${undoId}"]`)
  const ranges = page.locator('input[type=range]:visible:enabled')
  const count = Math.min(4, await ranges.count())
  const unique = (await undo.count()) === 1
  const visible = unique && (await undo.isVisible())
  if (!count) fail('Keyboard undo needs a visible, enabled slider')
  if (!visible) fail('Keyboard undo needs one visible undo button')
  if (!count || !unique) return 0
  const options = { timeout: 1000 }
  for (let i = 0; i < count; i++) {
    const slider = ranges.nth(i)
    const [empty, { original, home, end }] = await Promise.all([
      undo.isDisabled(options),
      slider.evaluate(rangeState, undefined, options),
    ])
    const arrow = original === end ? 'ArrowDown' : 'ArrowUp'
    for (const key of [arrow, 'Home', 'End']) {
      const label = 'Slider ' + (i + 1) + ' · ' + key + ' · '
      await slider.press(key, options)
      const value = await slider.inputValue(options)
      const target = key === 'Home' ? home : key === 'End' ? end : undefined
      if (target === undefined ? value === original : value !== target) {
        fail(label + 'did not reach the expected value')
        break
      }
      if (value !== original) {
        if (await undo.isDisabled(options)) {
          fail(label + 'input.value changed but undo is disabled')
          break
        }
        // Even a hidden button exposes whether input recorded history. Never activate it.
        if (!visible) break
        await undo.press('Enter', options)
        if ((await slider.inputValue(options)) !== original) {
          fail(label + 'undo was enabled and pressed but input.value was not restored')
          break
        }
      }
      if (empty && !(await undo.isDisabled(options))) {
        fail(label + 'unexpected extra undo entry')
        break
      }
    }
  }
  return count
}

function blank(browser: Browser, width: number, offline: boolean) {
  // browser.newPage creates an isolated context for each tab.
  return browser.newPage({
    viewport: { width, height: 800 },
    hasTouch: width === 320,
    serviceWorkers: 'block',
    acceptDownloads: false,
    offline,
  })
}

async function check(
  browser: Browser,
  url: string,
  width: number,
  clicks: Step[],
  sample?: Sample,
) {
  const page = (await sample?.blanks?.get(width)) ?? (await blank(browser, width, !!sample))
  const context = page.context()
  const errors = new Set<string>()
  const findings = new Set<string>()
  let geometry = ''
  const defects = new Set<string>()
  function record(issue: string, required = true) {
    if (phase === 'After tap · ') issue = phase + issue
    const target = required ? defects : findings
    if (target.size < 6) target.add(issue)
  }
  const colors = new Set<string>()
  const advice = new Set<string>()
  const images: { state: string; image: ImageAttachment }[] = []
  const buttons = new Map<string, boolean>()
  let phase = ''
  const sources = new Map<string, string>()
  function report(message: string) {
    if (errors.size >= 8) return
    const line = message.slice(0, 300).replace(/[\p{C}\p{Zl}\p{Zp}]/gu, ' ')
    errors.add(phase + line.replace(/^\s*AICODE_/, 'Page · AICODE_'))
  }
  const signal = AbortSignal.timeout(10000)
  const budget = { remaining: 16 * 1024 * 1024 }
  let requests = 0
  try {
    await context.routeWebSocket('**/*', (socket) => socket.close())
    await context.route('**/*', async (route) => {
      const request = route.request()
      const target = new URL(request.url())
      let path = target.pathname.slice(1)
      try {
        if (++requests > 128) throw Error('Request limit exceeded')
        if (target.origin !== origin || request.method() !== 'GET') throw Error('Blocked request')
        if (sample) {
          if (requests !== 1 || request.url() !== url) throw Error('Standalone document only')
          sources.set(target.pathname, 'HTML')
          await route.fulfill({
            body: sample.html,
            contentType: 'text/html; charset=utf-8',
            headers: {
              'Content-Security-Policy':
                "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; form-action 'none'; base-uri 'none'",
              'X-DNS-Prefetch-Control': 'off',
            },
          })
          return
        }
        path = decodeURIComponent(path)
        const contentType = types[extname(path).toLowerCase()]
        if (!contentType) throw Error('Unsupported resource')
        const file = await resolvePath(process.cwd(), path, signal)
        const { bytes } = await readBytes(file, signal, 4 * 1024 * 1024, budget)
        if (['document', 'script'].includes(request.resourceType()))
          sources.set(target.pathname, path)
        await route.fulfill({
          body: bytes,
          contentType: contentType.startsWith('text/')
            ? contentType + '; charset=utf-8'
            : contentType,
          headers: {
            'Content-Security-Policy':
              "default-src 'self' 'unsafe-inline' data:; connect-src 'self'; worker-src 'none'; form-action 'none'; base-uri 'self'",
            'X-DNS-Prefetch-Control': 'off',
          },
        })
      } catch {
        if (['document', 'script', 'stylesheet'].includes(request.resourceType()))
          report('Missing or blocked ' + request.resourceType() + ' · ' + path)
        await route.abort().catch(() => {})
      }
    })
    // Playwright's worker blocker probes an unavailable getter in opaque origins.
    let workerProbe = !!sample
    page.on('pageerror', (error) => {
      if (
        workerProbe &&
        error.name === 'SecurityError' &&
        error.message ===
          "Failed to read the 'serviceWorker' property from 'Navigator': Service worker is disabled because the context is sandboxed and lacks the 'allow-same-origin' flag."
      ) {
        workerProbe = false
      } else report(pageError(error, sources, record))
    })
    page.on('console', (msg) => {
      if (msg.type() !== 'error') return
      const text = msg.text()
      if (/Content Security Policy.*form-action/i.test(text))
        report('Form submission blocked by preview policy')
      else if (/(?:script|style).*Content Security Policy/i.test(text)) report(text)
    })
    const session = await context.newCDPSession(page)
    // Chromium can draw a partial shape without throwing a script exception.
    session.on('Log.entryAdded', ({ entry }) => {
      if (entry.source !== 'rendering' || entry.level !== 'error') return
      const path = entry.text.includes('<path> attribute d:')
      let issue = path ? 'Invalid SVG path data' : 'Browser rendering error'
      // Point to the drawing call without relaying page-controlled log text or URLs.
      const frame = entry.stackTrace?.callFrames.find((f) => f.url === url)
      if (frame) issue += ` at line ${frame.lineNumber + 1}, column ${frame.columnNumber + 1}`
      if (entry.text.includes('Unexpected end of attribute'))
        issue += ' (check incomplete commands or extra coordinates)'
      record(issue, path)
      report(issue)
    })
    await session.send('Log.enable')
    // Parse errors have no JavaScript stack. Chromium still reports their
    // zero-based source position separately from Playwright's pageerror.
    session.on('Runtime.exceptionThrown', ({ exceptionDetails: e }) => {
      if (!e.url || e.stackTrace?.callFrames.length) return
      const source = URL.parse(e.url)
      const path = source?.origin === origin && sources.get(source.pathname)
      if (!path) return
      report(`${path.slice(-128)}:${e.lineNumber + 1}:${e.columnNumber + 1}`)
      record(`Script error at line ${e.lineNumber + 1}, column ${e.columnNumber + 1}`)
    })
    await session.send('Runtime.enable')
    let expectingDocument = true
    if (clicks.length || sample) {
      // Unlike URL comparisons this catches reloads and permits same-document hash changes.
      await session.send('Page.enable')
      session.on('Page.frameNavigated', ({ frame }) => {
        if (frame.parentId) return
        if (!expectingDocument || frame.url !== url) report('Main document changed during preview')
        expectingDocument = false
      })
    }
    async function reload() {
      if (sample || errors.size || page.url().split('#')[0] !== url)
        throw new StepError('Cannot reload outside the trusted entry page')
      expectingDocument = true
      await page.reload({ timeout: 8000 })
      if (expectingDocument || errors.size) throw new StepError('Reload failed')
    }
    await page.goto(url, { timeout: 8000 })
    const tap = sample?.interact && width === 320
    for (let step = 0; step <= (tap ? 1 : clicks.length); step++) {
      if (step && tap) {
        if (errors.size) break
        const button = page.locator('button:visible:enabled').first()
        if (
          !(await activate(button, true, sample?.preflight ? 250 : 1000).then(
            () => true,
            () => false,
          ))
        )
          break
        phase = 'After tap · '
      } else if (step) {
        if (errors.size) break
        const current = clicks[step - 1]!
        const { action, output } = current
        phase = `Step ${step} ${/^[+@]/.test(action) ? '' : '#'}${action}${output ? '=' + output : ''} · `
        try {
          const change =
            width === 1280 && sample?.desktopChange?.step === step
              ? sample.desktopChange
              : undefined
          const before = change && (await region(page, change.id))
          await interact(page, session, current, width === 320, reload, sample?.preflight)
          if (change && before) {
            const n = await changedRegions(page, change, [before, await region(page, change.id)])
            if (n < 0) throw new Error('Desktop region resized during comparison')
            if (n !== change.columns * change.rows)
              throw new StepError(
                `Only ${n}/${change.columns * change.rows} regions changed in #${change.id} (${change.columns}×${change.rows}).` +
                  (await gridHint(page, change.id).catch(() => '')),
              )
          }
        } catch (error) {
          if (!sample || page.isClosed()) throw error
          // Preserve both views without forwarding expected values or browser logs.
          const actions = clicks
            .slice(0, step)
            .map((s) => s.action)
            .join(' → ')
          const reason = error instanceof StepError ? error.message : 'Check incomplete'
          const failed = `Step ${step} failed · ${actions} · ${reason}`
          report(failed)
          record(failed, error instanceof StepError)
        }
        if (errors.size) break
      }
      const pair = !step && width === 1280 ? sample?.desktopPair : undefined
      const { result, exceptionDetails } = await session.send('Runtime.evaluate', {
        expression: `(${layout.toString()})(${errors.size ? 'undefined' : 'getEventListeners'},${JSON.stringify(pair)})`,
        includeCommandLineAPI: true,
        awaitPromise: true,
        returnByValue: true,
      })
      if (exceptionDetails || !Array.isArray(result.value?.issues))
        throw Error('Page inspection failed')
      const capture = sample?.screenshots && !errors.size && page.url().split('#')[0] === url
      if (sample && !step && width === 1280 && Array.isArray(result.value.surfaces)) {
        const boxes = result.value.surfaces
          .slice(0, 4)
          .filter(
            (s: unknown) =>
              typeof s === 'string' &&
              /^(?:(?:canvas|svg|div|section|main|table|left|right)(?: hidden| covered)? \d{1,5}×\d{1,5} at -?\d{1,5},-?\d{1,5}|(?:left|right) missing or duplicate)$/.test(
                s,
              ),
          )
        if (boxes.length) geometry = ' · viewport 1280×800 · ' + boxes.join(', ')
        const parent = result.value.containerLabel
        const css = () =>
          typeof parent === 'string' && /^[a-z][\w-]*([.#][\w-]+)?$/.test(parent)
            ? styleLocations(sample.html, ' · inspect ' + parent + ' ')
            : ''
        if (pair && result.value.paired !== true) {
          if (geometry.includes(' covered ')) geometry += ' · Check overlays and stacking order.'
          const sizes = result.value.wrapped
          if (
            Array.isArray(sizes) &&
            sizes.length === 4 &&
            sizes.every((v) => Number.isInteger(v) && v >= 0 && v <= 99999)
          ) {
            const [a, gap, b, width] = sizes
            geometry += ` · flex-wrap:wrap, items ${a} + ${gap} gap + ${b}px in ${width}px. Set desktop columns on the parent (e.g. grid with minmax(0,1fr) auto). Preserve mobile stacking.`
          }
          const issue =
            'Keep both panels fully visible side by side, left then right' + geometry + css()
          report(issue)
          record(issue)
          geometry = ''
        } else if (boxes.some((box: string) => Number(box.split(',')[1]) >= 800)) {
          geometry += ' · Below the desktop fold. If a shared view was requested, fix the layout.'
          if (parent) geometry += ' Check flex wrapping and child widths' + css()
          advice.add('AICODE_BELOW_FOLD')
        }
      }
      // Read only built-in categories in SDK feedback. Never forward DOM text.
      for (const issue of result.value.issues) {
        report(issue)
        if (sample && issue.startsWith('Horizontal overflow · ')) {
          // Confirm the document, not an intentionally scrollable panel, with Chromium.
          const { cssContentSize, cssLayoutViewport } = await session.send('Page.getLayoutMetrics')
          const viewport = cssLayoutViewport.clientWidth
          const content = cssContentSize.width
          if (content > viewport) {
            const track = /\((?:inline-)?(?:grid|flex), \d{1,6}px wide, contents \d{1,6}px\)/.exec(
              issue,
            )
            const hint = track ? ' · check child min-width ' + track[0] : ''
            record(
              `Horizontal overflow · content ${content}px exceeds viewport ${viewport}px` +
                hint +
                styleLocations(sample.html, issue),
            )
          }
          continue
        }
        const kind =
          /^(Broken image|Tiny hit area|No click handler|Clipped|Offscreen|Covered|Visible despite hidden) · /.exec(
            issue,
          )
        if (kind && findings.size < 6) {
          const bounds = /\d{1,5}×\d{1,5} at -?\d{1,5},-?\d{1,5}/.exec(issue)
          record(
            kind[1]! +
              (bounds ? ' · ' + bounds[0] : '') +
              (sample ? styleLocations(sample.html, issue) : ''),
            false,
          )
        }
      }
      // Compare observed states only. Border or icon changes can still be sufficient.
      if (Array.isArray(result.value.buttons))
        for (const pair of result.value.buttons.slice(0, 32)) {
          if (!Array.isArray(pair)) continue
          const [key, disabled] = pair
          if (typeof key !== 'string' || key.length > 256 || typeof disabled !== 'boolean') continue
          if (buttons.get(key) === !disabled) advice.add('AICODE_DISABLED')
          buttons.set(key, disabled)
        }
      if (result.value.shortHeading === true) advice.add('AICODE_HEADING')
      if (result.value.placeholderOnly === true) advice.add('AICODE_LABEL')
      if (result.value.clippedPlaceholder === true) advice.add('AICODE_PLACEHOLDER')
      const { overlap, stretch } = result.value
      if (typeof stretch === 'number' && stretch >= 1.5 && stretch < 100)
        advice.add('AICODE_STRETCH ' + stretch.toFixed(1))
      if (typeof overlap === 'string' && /^\d{1,4},\d{1,4}$/.test(overlap))
        advice.add('AICODE_OVERLAP ' + overlap)
      if (Array.isArray(result.value.colors))
        for (const pair of result.value.colors.slice(0, 32)) colors.add(pair)
      if (capture && (!step || (width === 320 && (tap || step === clicks.length || errors.size)))) {
        const jpeg = await page.screenshot({
          // Include controls below the fold without changing the viewport or
          // allowing the document to choose an unbounded image size.
          ...(width === 320 &&
            (!step || (await page.evaluate(() => scrollY <= 800))) && {
              fullPage: true,
              clip: { x: 0, y: 0, width, height: 1600 },
            }),
          type: 'jpeg',
          quality: 70,
          animations: 'disabled',
          timeout: 3000,
        })
        if (jpeg.length <= 180000)
          images.push({
            state: width + (!step ? 'px initial' : tap ? 'px after tap' : 'px after step ' + step),
            image: { mimeType: 'image/jpeg', data: jpeg.toString('base64') },
          })
      }
    }
    const undo = width === 1280 && sample?.rangeUndo
    if (undo && errors.size && !sample?.preflight)
      geometry +=
        ' · Not run: slider ↑/↓ or Home/End → ' +
        undo +
        ' → original input.value. Check both history capture and control values on redraw.'
    else if (undo) {
      try {
        // A pre-edit layout failure must not mask independent keyboard defects.
        let failed = false
        const checked = await checkRanges(page, undo, (issue) => {
          failed = true
          report(issue)
          record(issue)
        })
        if (!failed) geometry += ' · keyboard undo on ' + checked + ' sliders'
        else if (checked)
          geometry +=
            ' · Capture state before the first input mutates it, once per key or drag. On undo/redo redraw the view AND set each input.value from restored state.'
      } catch {
        report('Slider check incomplete')
        record('Slider check incomplete', false)
      }
    }
  } catch (error) {
    report(error instanceof Error ? error.message : 'Preview failed')
  } finally {
    await context.close()
  }
  const ok = clicks.length
    ? `OK · ${clicks.length} steps`
    : sample?.interact && width === 320 && !phase
      ? 'Initial only, no tap'
      : 'OK'
  const reportText =
    width +
    'px · ' +
    (errors.size
      ? sample
        ? [...defects, ...findings].slice(0, 6).join(', ') || 'Browser check failed'
        : [...errors].join('\n').slice(0, 1200)
      : ok)
  return {
    reportText:
      (sample && !errors.size ? reportText.replace('OK', 'no blocking errors') : reportText) +
      geometry,
    colors: [...colors],
    advice,
    width,
    images,
    failed: !!errors.size,
    defect: !!defects.size,
    tapped: !!phase && !clicks.length,
  }
}

async function main([entry, channel = 'chrome', option, ...steps]: string[]) {
  if (
    !entry?.endsWith('.html') ||
    !['chrome', 'msedge'].includes(channel) ||
    (option !== undefined && (option !== '--click' || !steps.length)) ||
    steps.length > 4
  )
    throw Error(
      'Usage: node verify.ts index.html [chrome|msedge [--click (buttonId|id@x,y|+ms)[=outputId[=expected text]] | @reload=outputId[=expected text] ...]]',
    )
  const clicks = steps.map((raw) => parseStep(raw, true))
  const page = await inspectPage(process.cwd(), entry, AbortSignal.timeout(2000))
  if (page?.missing.length) {
    console.log('Missing local files · ' + page.missing.join(', ') + ' · browser not started')
    process.exitCode = 1
    return
  }
  const { reports, diagnostics } = await render(entry, channel, clicks)
  if (reports.some((r) => r.failed)) process.exitCode = 1
  console.log(reports.map((r) => r.reportText).join('\n'))
  if (diagnostics) console.log(diagnostics)
}

async function launch(channel: string) {
  const { chromium } = await import('playwright-core')
  return chromium.launch({
    channel,
    headless: true,
    chromiumSandbox: true,
    timeout: 10000,
    args: [
      '--host-resolver-rules=MAP * ~NOTFOUND',
      '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
    ],
  })
}

async function render(
  entry: string,
  source: string | Browser,
  clicks: Step[],
  sample?: Sample,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted()
  const url = origin + '/' + entry.split(/[\\/]/).map(encodeURIComponent).join('/')
  const browser = typeof source === 'string' ? await launch(source) : source
  const close = () => void browser.close().catch(() => {})
  const timer = setTimeout(close, sample ? 30000 : 18000)
  signal?.addEventListener('abort', close, { once: true })
  try {
    signal?.throwIfAborted()
    const reports = await Promise.all(
      widths.map((width) => check(browser, url, width, clicks, sample)),
    )
    const hints = new Set<string>()
    for (const pair of reports.flatMap((r) => r.colors)) {
      if (typeof pair !== 'string' || pair.length > 40) continue
      const [fg, bg] = pair.split('|').map(color)
      if (!fg || !bg) continue
      const ratio = (fg.luminance + 0.05) / (bg.luminance + 0.05)
      const contrast = Math.max(ratio, 1 / ratio).toFixed(2)
      if (Number(contrast) < 4.5) hints.add(`AICODE_CONTRAST ${fg.hex} ${bg.hex} ${contrast}`)
      if (hints.size === 2) break
    }
    const diagnostics = reports.flatMap((r) => [...r.advice].map((note) => note + ' ' + r.width))
    return { reports, diagnostics: [...diagnostics, ...hints].join('\n') }
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', close)
    if (typeof source === 'string') await browser.close()
  }
}

/** Explicit opt-in for one standalone document. Never serve the project directory. */
export function browserReview(
  entry: string,
  {
    channel = 'chrome',
    screenshots,
    interact,
    desktopPair,
    desktopChange,
    rangeUndo,
    requireRepair,
    preflight,
    prewarm,
  }: {
    channel?: 'chrome' | 'msedge'
    screenshots?: boolean
    interact?: boolean | readonly string[]
    desktopPair?: Sample['desktopPair']
    desktopChange?: Change
    rangeUndo?: string
    requireRepair?: boolean
    preflight?: boolean
    prewarm?: boolean
  } = {},
): Plugin {
  const steps = typeof interact === 'object' ? interact : []
  if (steps.length > 4) throw Error('Expected up to four preview steps')
  const clicks = steps.map((raw) => parseStep(raw))
  const actions = clicks.map((step) => step.action).join(' → ')
  const deliver = requireRepair && !screenshots && clicks.some((step) => step.output)
  if (rangeUndo !== undefined && !/^[\p{L}\p{N}_:.-]{1,80}$/u.test(rangeUndo))
    throw Error('Expected an undo button ID')
  if (
    desktopChange &&
    (typeof desktopChange.id !== 'string' ||
      !/^[\p{L}\p{N}_:.-]{1,80}$/u.test(desktopChange.id) ||
      !clicks[desktopChange.step - 1] ||
      !Number.isInteger(desktopChange.step) ||
      ![desktopChange.columns, desktopChange.rows].every(
        (n) => Number.isInteger(n) && n > 0 && n <= 16,
      ))
  )
    throw Error('Expected a desktop target, interaction step and region counts from 1 to 16')
  if (
    desktopPair !== undefined &&
    (!Array.isArray(desktopPair) ||
      desktopPair.length !== 2 ||
      desktopPair[0] === desktopPair[1] ||
      ![...desktopPair].every(
        (id) => typeof id === 'string' && /^[\p{L}\p{N}_:.-]{1,80}$/u.test(id),
      ))
  )
    throw Error('Expected two distinct desktop element IDs')
  return {
    name: 'browser-review',
    inject: preflight ? ['tools'] : [],
    apply(ctx) {
      const masks = new WeakMap<AbortSignal, (s: string) => string>()
      const failures = new WeakMap<AbortSignal, string>()
      // Reuse the process, never a page, storage or network routes.
      const browsers = new Map<AbortSignal, Promise<Browser>>()
      const prepared = new WeakMap<Browser, Blanks>()
      let disposed = false
      function browserFor(signal: AbortSignal) {
        const current = browsers.get(signal)
        if (current) return current
        const browser = launch(channel)
        browsers.set(signal, browser)
        const forget = () => {
          if (browsers.get(signal) === browser) browsers.delete(signal)
        }
        void browser.then((instance) => instance.once('disconnected', forget), forget)
        return browser
      }
      // Prepare fresh, empty contexts during generation. Only a verified read or save supplies HTML.
      if (prewarm)
        ctx.on('context/tools', (signal, tools, { verifiedBatch }) => {
          if (verifiedBatch || !tools.some((t) => t.name === 'write' || t.name === 'edit')) return
          // Let the host dispatch its model request before resolving Playwright.
          setImmediate(async () => {
            if (!masks.has(signal) || disposed || signal.aborted) return
            const pending = browserFor(signal)
            const browser = await pending.catch(() => undefined)
            if (!browser || browsers.get(signal) !== pending || prepared.has(browser)) return
            prepared.set(
              browser,
              new Map(widths.map((w) => [w, blank(browser, w, true).catch(() => undefined)])),
            )
          })
          return undefined
        })
      const close = async (signal: AbortSignal) => {
        const browser = browsers.get(signal)
        browsers.delete(signal)
        await browser?.then((b) => b.close()).catch(() => {})
      }
      ctx.on('agent/settle', async (signal, phase) => {
        if (phase !== 'close') return
        masks.delete(signal)
        await close(signal)
      })
      ctx.effect(() => async () => {
        disposed = true
        await Promise.all([...browsers.keys()].map(close))
      })
      if (requireRepair) ctx.on('agent/block', (signal) => failures.get(signal))
      ctx.on('agent/open', (signal, { mask }) => {
        masks.set(signal, mask)
      })
      const reviewed = new WeakMap<AbortSignal, boolean>()
      // Ask for an explicit handoff decision only for a fully attached, checked page.
      // An empty string keeps the task open. The actual editor and all approval gates stay intact.
      if (preflight && deliver)
        ctx.on('context/tools', (signal, tools, { focused }) => {
          if (!(focused === 1 && reviewed.get(signal)) && !failures.has(signal)) return
          const edit = tools.find((tool) => tool.name === 'edit')
          if (!edit) return
          const { properties, required } = edit.parameters
          const fields = properties as Record<string, { type?: string }> | undefined
          if (fields?.final?.type !== 'string' || fields.edits?.type !== 'array') return
          if (!Array.isArray(required) || !required.includes('path') || required.includes('final'))
            return
          const pageEdit = {
            ...edit,
            description:
              'Group unique, non-overlapping edits:[{old,new}]. Set final to a change summary in the user’s language, or "" if unfinished.',
            parameters: { ...edit.parameters, required: [...required, 'final'] },
          }
          return tools.map((tool) => (tool === edit ? pageEdit : tool))
        })
      if (preflight)
        ctx.on('workspace/preflight', (path, signal) => {
          if (path !== entry || reviewed.has(signal) || !ctx.tools.has('edit')) return
          return async (root, version, fileId) => {
            try {
              const page = await inspectPage(root, path, signal)
              if (
                !page ||
                identity(page.stat) !== fileId ||
                contentVersion(page.content) !== version
              )
                return
              if (!page.standalone) return ''
              const result = await review(path, page.content, signal, true)
              const current = await snapshot(
                await resolvePath(root, path, signal),
                signal,
                256 * 1024,
              )
              if (identity(current.stat) === fileId && current.content === page.content) {
                reviewed.set(signal, !!result?.deliver)
                return result?.note
              }
            } catch {
              signal.throwIfAborted()
            }
            return undefined
          }
        })
      ctx.on('code/preview', review)
      async function review(path: string, html: string, signal: AbortSignal, before = false) {
        if (path !== entry || disposed) return
        if (!before) reviewed.set(signal, false)
        if (failures.has(signal)) failures.set(signal, 'Browser recheck incomplete.')
        if (masks.get(signal)?.(html) !== html)
          return { note: 'Browser preview skipped for protected content.', images: [] }
        try {
          signal.throwIfAborted()
          const browser = await browserFor(signal)
          const blanks = prepared.get(browser)
          prepared.delete(browser)
          const { reports, diagnostics } = await render(
            entry,
            browser,
            clicks,
            {
              html,
              blanks,
              preflight: before,
              screenshots: !before && screenshots,
              desktopPair,
              desktopChange,
              rangeUndo,
              interact: interact === true,
            },
            signal,
          )
          const states = reports
            .map(
              (r) =>
                r.reportText + (r.tapped ? ' (initial and after first enabled button tap)' : ''),
            )
            .join(' · ')
          const frames = reports.flatMap((r) => r.images)
          const failed = reports.some((r) => r.failed)
          // Only confirmed defects use the agent's existing bounded repair loop.
          const defect = requireRepair && reports.some((r) => r.defect)
          // Keep the full bounded report for repair, even if the tool receipt is evicted.
          if (defect && !before) failures.set(signal, states)
          else if (!failed) failures.delete(signal)
          const note = [
            'Offline browser · ' + states,
            actions && (!failed ? 'Actions: ' + actions : before && 'Planned actions: ' + actions),
            frames.length && 'Captured views: ' + frames.map((f) => f.state).join(', '),
            !defect && previewNotes(diagnostics),
            before
              ? deliver
                ? 'Pre-edit only. Fix related issues together. If complete, include edit.final with the change only. The verifier reports checks after saving.'
                : 'Pre-edit observations. Check causes against the source. Fix related issues together. Saving reruns full checks.'
              : failed
                ? 'Fix all reported failures together. Saving reruns these checks.'
                : frames.length
                  ? 'Review the views for concrete defects. If complete, report now.'
                  : diagnostics
                    ? 'Review these findings. Use edit.final if a fix completes the page.'
                    : 'Checks passed. Report now unless a requirement is unmet. Claim only the interactions listed here.',
          ]
            .filter(Boolean)
            .join('\n')
          return {
            note,
            images: frames.map((f) => f.image),
            passed: !failed && !diagnostics,
            deliver,
            repair: !before && !!defect,
            receipt:
              deliver && !before && !failed && !diagnostics
                ? '✓ 320px / 1280px · ' +
                  actions +
                  (rangeUndo ? ' · 1280px ⌨ ↑/↓, Home/End → ' + rangeUndo : '')
                : undefined,
          }
        } catch {
          await close(signal)
          signal.throwIfAborted()
          return {
            note: 'Browser preview unavailable. Report the visual verification gap.',
            images: [],
          }
        }
      }
    },
  }
}

if (import.meta.main)
  await main(process.argv.slice(2)).catch((error) => {
    console.error(error.message)
    process.exitCode = 2
  })
