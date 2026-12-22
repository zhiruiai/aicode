import { extname } from 'node:path'
import { chromium, type Browser } from 'playwright-core'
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

async function check(browser: Browser, url: string, width: number) {
  const context = await browser.newContext({
    viewport: { width, height: 800 },
    serviceWorkers: 'block',
    acceptDownloads: false,
  })
  const errors = new Set<string>()
  function report(message: string) {
    if (errors.size < 8) errors.add(message.slice(0, 300).replace(/\p{C}/gu, ' '))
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
        path = decodeURIComponent(path)
        const contentType = types[extname(path).toLowerCase()]
        if (!contentType) throw Error('Unsupported resource')
        const file = await resolvePath(process.cwd(), path, signal)
        const { bytes } = await readBytes(file, signal, 4 * 1024 * 1024, budget)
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
    page.on('pageerror', (error) => report(error.name + ' · ' + error.message))
    page.on('console', (msg) => {
      if (msg.type() === 'error' && /(?:script|style).*Content Security Policy/i.test(msg.text()))
        report(msg.text())
    })
    await page.goto(url, { timeout: 8000 })
    const size = await page.evaluate(async () => {
      await document.fonts.ready
      await new Promise(requestAnimationFrame)
      const root = document.documentElement
      const viewport = root.clientWidth
      const content = root.scrollWidth
      const outside = new Set<string>()
      if (content > viewport) {
        const elements = document.body.getElementsByTagName('*')
        for (let i = 0; i < Math.min(2048, elements.length) && outside.size < 4; i++) {
          const el = elements[i]!
          if (el.getBoundingClientRect().right <= viewport) continue
          const name = el.id ? '#' + el.id : el.classList.length ? '.' + el.classList[0] : ''
          outside.add(el.localName + name)
        }
      }
      return { viewport, content, outside: [...outside].join(', ') }
    })
    if (size.content > size.viewport)
      report(
        'Horizontal overflow · content ' +
          size.content +
          'px exceeds viewport ' +
          size.viewport +
          'px' +
          (size.outside ? ' · inspect ' + size.outside : ''),
      )
  } catch (error) {
    report(error instanceof Error ? error.message : 'Preview failed')
  } finally {
    await context.close()
  }
  if (errors.size) process.exitCode = 1
  console.log(width + 'px · ' + (errors.size ? [...errors].join('\n') : 'OK'))
}

async function main([entry, channel = 'chrome', ...extra]: string[]) {
  if (!entry?.endsWith('.html') || !['chrome', 'msedge'].includes(channel) || extra.length)
    throw Error('Usage: node verify.ts index.html [chrome|msedge]')
  await resolvePath(process.cwd(), entry, AbortSignal.timeout(2000))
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
  const timer = setTimeout(() => void browser.close(), 18000)
  try {
    await Promise.all([320, 1280].map((width) => check(browser, url, width)))
  } finally {
    clearTimeout(timer)
    await browser.close()
  }
}

if (import.meta.main)
  main(process.argv.slice(2)).catch((error) => {
    console.error(error.message)
    process.exitCode = 2
  })
