import { extname } from 'node:path'
import type { Browser, CDPSession, Locator, Page } from 'playwright-core'
import type { ImageAttachment, Plugin } from '../../../dist/index.js'
import { inspectPage } from '../../../dist/plugins/code/html.js'
import { previewNotes } from '../../../dist/plugins/code/page.js'
import { readBytes, resolvePath } from '../../../dist/plugins/workspace/files.js'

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
async function layout(listeners?: (target: EventTarget) => object) {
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
  inspect: for (let i = 0; i < Math.min(2048, elements.length) && issues.size < 6; i++) {
    const el = elements[i]!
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
    // A badge crossing one point does not necessarily obscure the action.
    if (
      [-1, 1].every((dx) =>
        [-1, 1].every((dy) =>
          hit.contains(document.elementFromPoint(x + (dx * width) / 4, y + (dy * height) / 4)),
        ),
      )
    )
      issues.add('Covered · ' + box + ' by ' + label(hit))
  }
  const result = [...issues]
  if (content > viewport)
    result.unshift(
      `Horizontal overflow · content ${content}px exceeds viewport ${viewport}px` +
        (outside.size ? ' · inspect ' + (container || [...outside.values()].join(', ')) : ''),
    )
  return {
    issues: result,
    colors: [...colors],
    buttons,
    shortHeading,
    placeholderOnly,
    clippedPlaceholder,
    stretch,
    overlap,
  }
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

function parseStep(raw: string) {
  const match =
    /^([\p{L}\p{N}_:.-]{1,80}|\+[1-9]\d{0,6})(?:=([\p{L}\p{N}_:.-]{1,80})(?:=([^\p{Cc}\p{Zl}\p{Zp}]{1,160}))?)?$/u.exec(
      raw,
    )
  if (!match || (raw.startsWith('+') && Number(match[1]) > 3600000) || match[3]?.trim() === '')
    throw Error('Expected (buttonId|+ms)[=outputId[=expected text]]')
  return { action: match[1]!, output: match[2], expected: match[3]?.trim() }
}
type Step = ReturnType<typeof parseStep>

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
  }
  if (expected !== undefined) return () => read() === expected
  const before = read()
  if (before === undefined) throw Error('Output unavailable')
  return () => {
    const after = read()
    return after !== undefined && after !== before
  }
}

// A clipped button can share its bounding box with every other segment.
// Choose a point owned by this button; Playwright still checks actionability.
async function activate(button: Locator, touch: boolean, timeout = 2000) {
  await button.scrollIntoViewIfNeeded({ timeout })
  const position = await button.evaluate(
    (el) => {
      if (getComputedStyle(el).clipPath === 'none') return
      const box = el.getBoundingClientRect()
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
    },
    undefined,
    { timeout },
  )
  if (touch) await button.tap({ timeout, position })
  else await button.click({ timeout, position })
}

async function press(page: Page, id: string, touch: boolean) {
  const button = page.locator(
    `:is(button,input[type=button],input[type=submit],[role=button])[id="${id}"]`,
  )
  // Playwright call logs can include DOM excerpts and form values.
  try {
    await activate(button, touch)
  } catch (error) {
    throw Error(
      error instanceof Error && error.name === 'TimeoutError'
        ? 'Button not actionable within 2s'
        : 'Expected a unique, actionable button',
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

async function interact(page: Page, session: CDPSession, step: Step, touch: boolean) {
  const { action, output, expected } = step
  const check =
    output &&
    (await page.evaluateHandle(observeText, step).catch(() => {
      throw Error(`Expected a unique visible output #${output}`)
    }))
  try {
    if (action.startsWith('+')) await advance(session, Number(action))
    else await press(page, action, touch)
    if (check) {
      await page
        .waitForFunction((matches) => matches(), check, { timeout: 2000 })
        .catch(() => {
          const issue =
            expected === undefined ? 'No visible text change' : 'Expected text not observed'
          throw Error(`${issue} in #${output} within 2s`)
        })
    }
  } finally {
    if (check) await check.dispose().catch(() => {})
  }
}

interface Sample {
  html: string
  screenshots?: boolean
  interact?: boolean
}

async function check(
  browser: Browser,
  url: string,
  width: number,
  clicks: Step[],
  sample?: Sample,
) {
  const context = await browser.newContext({
    viewport: { width, height: 800 },
    hasTouch: width === 320,
    serviceWorkers: 'block',
    acceptDownloads: false,
    offline: !!sample,
  })
  const errors = new Set<string>()
  const findings = new Set<string>()
  let defect: string | undefined
  function record(issue: string, required = true) {
    if (phase === 'After tap · ') issue = phase + issue
    if (required) defect ??= issue
    if (findings.size < 6) findings.add(issue)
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
    const page = await context.newPage()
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
    if (clicks.length || sample) {
      // Unlike URL comparisons this catches reloads and permits same-document hash changes.
      await session.send('Page.enable')
      let initial = true
      session.on('Page.frameNavigated', ({ frame }) => {
        if (frame.parentId) return
        if (!initial || frame.url !== url) report('Main document changed during preview')
        initial = false
      })
    }
    await page.goto(url, { timeout: 8000 })
    const tap = sample?.interact && width === 320
    for (let step = 0; step <= (tap ? 1 : clicks.length); step++) {
      if (step && tap) {
        if (errors.size) break
        const button = page.locator('button:visible:enabled').first()
        if (
          !(await activate(button, true, 1000).then(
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
        phase = `Step ${step} ${action.startsWith('+') ? '' : '#'}${action}${output ? '=' + output : ''} · `
        try {
          await interact(page, session, current, width === 320)
        } catch (error) {
          if (!sample || page.isClosed()) throw error
          // Preserve both views without forwarding expected values or browser logs.
          const failed = `Step ${step} failed`
          report(failed)
          record(failed)
        }
        if (errors.size) break
      }
      const { result, exceptionDetails } = await session.send('Runtime.evaluate', {
        expression: `(${layout.toString()})(${errors.size ? '' : 'getEventListeners'})`,
        includeCommandLineAPI: true,
        awaitPromise: true,
        returnByValue: true,
      })
      if (exceptionDetails || !Array.isArray(result.value?.issues))
        throw Error('Page inspection failed')
      // Read only built-in categories in SDK feedback. Never forward DOM text.
      const capture = sample?.screenshots && !errors.size && page.url().split('#')[0] === url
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
              `Horizontal overflow · content ${content}px exceeds viewport ${viewport}px` + hint,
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
          record(kind[1]! + (bounds ? ' · ' + bounds[0] : ''), false)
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
        ? [...findings].join(', ') || 'Browser check failed'
        : [...errors].join('\n').slice(0, 1200)
      : ok)
  return {
    reportText,
    colors: [...colors],
    advice,
    width,
    images,
    failed: !!errors.size,
    defect,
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
      'Usage: node verify.ts index.html [chrome|msedge [--click (buttonId|+ms)[=outputId[=expected text]] ...]]',
    )
  const clicks = steps.map(parseStep)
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

async function render(
  entry: string,
  channel: string,
  clicks: Step[],
  sample?: Sample,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted()
  const { chromium } = await import('playwright-core')
  const url = origin + '/' + entry.split(/[\\/]/).map(encodeURIComponent).join('/')
  const browser = await chromium.launch({
    channel,
    headless: true,
    chromiumSandbox: true,
    timeout: 10000,
    args: [
      '--host-resolver-rules=MAP * ~NOTFOUND',
      '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
    ],
  })
  const close = () => void browser.close().catch(() => {})
  const timer = setTimeout(close, sample ? 30000 : 18000)
  signal?.addEventListener('abort', close, { once: true })
  try {
    signal?.throwIfAborted()
    const reports = await Promise.all(
      [320, 1280].map((width) => check(browser, url, width, clicks, sample)),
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
    await browser.close()
  }
}

/** Explicit opt-in for one standalone document. Never serve the project directory. */
export function browserReview(
  entry: string,
  {
    channel = 'chrome',
    screenshots,
    interact,
    requireRepair,
  }: {
    channel?: 'chrome' | 'msedge'
    screenshots?: boolean
    interact?: boolean | readonly string[]
    requireRepair?: boolean
  } = {},
): Plugin {
  const steps = typeof interact === 'object' ? interact : []
  if (steps.length > 4) throw Error('Expected up to four preview steps')
  const clicks = steps.map(parseStep)
  return {
    name: 'browser-review',
    apply(ctx) {
      const masks = new WeakMap<AbortSignal, (s: string) => string>()
      const failures = new WeakMap<AbortSignal, string>()
      if (requireRepair) ctx.on('agent/block', (signal) => failures.get(signal))
      ctx.on('agent/open', (signal, { mask }) => {
        masks.set(signal, mask)
      })
      ctx.on('code/preview', async (path, html, signal) => {
        if (path !== entry) return
        if (failures.has(signal)) failures.set(signal, 'Browser recheck incomplete.')
        if (masks.get(signal)?.(html) !== html)
          return { note: 'Browser preview skipped for protected content.', images: [] }
        try {
          const { reports, diagnostics } = await render(
            entry,
            channel,
            clicks,
            { html, screenshots, interact: interact === true },
            signal,
          )
          const states = reports.map(
            (r) => r.reportText + (r.tapped ? ' (initial and after first enabled button tap)' : ''),
          )
          const frames = reports.flatMap((r) => r.images)
          const failed = reports.some((r) => r.failed)
          // Only confirmed defects use the agent's existing bounded repair loop.
          const defect = requireRepair && reports.find((r) => r.defect)?.defect
          if (defect) failures.set(signal, defect)
          else if (!failed) failures.delete(signal)
          const note = [
            'Offline browser · ' + states.join(' · '),
            frames.length && 'Captured views: ' + frames.map((f) => f.state).join(', '),
            previewNotes(diagnostics),
            failed
              ? 'Fix the standalone page in a single-file edit and check the next preview before finishing.'
              : 'Compare the drawing to the displayed values. Check legibility, collisions and control states in each view. Fix concrete defects only.',
          ]
            .filter(Boolean)
            .join('\n')
          return { note, images: frames.map((f) => f.image), passed: !failed && !diagnostics }
        } catch {
          signal.throwIfAborted()
          return {
            note: 'Browser preview unavailable. Report the visual verification gap.',
            images: [],
          }
        }
      })
    },
  }
}

if (import.meta.main)
  main(process.argv.slice(2)).catch((error) => {
    console.error(error.message)
    process.exitCode = 2
  })
