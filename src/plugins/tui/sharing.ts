import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Context } from 'cordis'
import { version } from '../../version.ts'
import { maskCredentials, printable } from '../redaction.ts'

interface Sharing {
  signal: () => AbortSignal
  approve: (title: string, body: string, signal: AbortSignal) => Promise<boolean>
  mask: (text: string) => string
  report?: (text: string) => Promise<string>
  token?: string
  fetch?: typeof globalThis.fetch
}

async function localView(text: string, signal: AbortSignal) {
  // Keep the 256-bit capability on a single line in a standard 80-column terminal.
  const path = '/' + randomBytes(32).toString('base64url')
  const host = '127.0.0.1'
  let authority = ''
  const server = createServer({ requestTimeout: 10000, headersTimeout: 5000 }, (req, res) => {
    if (!authority || req.headers.host !== authority || req.url !== path || req.method !== 'GET') {
      res.writeHead(404).end()
      return
    }
    res
      .writeHead(200, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'; sandbox",
        'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff',
        'Cross-Origin-Resource-Policy': 'same-origin',
      })
      .end(text)
  })
  const timer = setTimeout(close, 15 * 60 * 1000).unref()
  function close() {
    clearTimeout(timer)
    authority = ''
    server.close()
    server.closeAllConnections()
  }
  try {
    server.listen(0, host)
    await once(server, 'listening')
    signal.throwIfAborted()
    authority = host + ':' + (server.address() as AddressInfo).port
    return { url: 'http://' + authority + path, close }
  } catch (error) {
    close()
    throw error
  }
}

async function upload(content: string, token: string, signal: AbortSignal, send = fetch) {
  const response = await send('https://api.github.com/gists', {
    method: 'POST',
    redirect: 'error',
    headers: {
      Authorization: 'Bearer ' + token,
      Accept: 'application/vnd.github+json',
      'Content-Type': 'application/json',
    },
    signal: AbortSignal.any([signal, AbortSignal.timeout(20000)]),
    body: JSON.stringify({ public: false, files: { 'aicode.txt': { content } } }),
  })
  if (response.status !== 201) {
    await response.body?.cancel()
    throw Error('GitHub Gist · HTTP ' + response.status)
  }
  const value = (await response.json()) as { html_url?: unknown; public?: unknown }
  if (
    !value ||
    value.public !== false ||
    typeof value.html_url !== 'string' ||
    !/^https:\/\/gist\.github\.com\/(?:[\w-]+\/)?[a-f0-9]+$/.test(value.html_url)
  )
    throw Error('请在 GitHub 中检查分享结果，未获得有效的非公开链接')
  return value.html_url
}

export function registerSharing(ctx: Context, options: Sharing) {
  const { dialog, sessions } = ctx
  const { approve, mask, report, token } = options
  const lifetime = new AbortController()
  let local: Awaited<ReturnType<typeof localView>> | undefined
  const clean = (s: string) => {
    let text = mask(printable(s.replaceAll('\r\n', '\n')))
    if (token) text = text.replaceAll(token, '[redacted]')
    return maskCredentials(text)
  }
  using pending = new DisposableStack()
  pending.defer(() => {
    lifetime.abort()
    local?.close()
  })
  pending.defer(
    dialog.add('share', '[local | gist | stop]  预览后分享当前问答', async (arg) => {
      const signal = AbortSignal.any([options.signal(), lifetime.signal])
      signal.throwIfAborted()
      if (arg === 'stop') {
        local?.close()
        local = undefined
        return '已关闭本机分享 · 不影响 GitHub 上的内容'
      }
      if (!arg) {
        const index = await ctx.ui.select('选择分享方式 · 仅包含问答，可能含源码和敏感信息', [
          '取消',
          '本机只读链接 · 有效 15 分钟',
          'GitHub 非公开 Gist · 持有链接者均可访问',
          '关闭本机链接',
        ])
        if (!index) return '已取消'
        return dialog.command('/share ' + ['', 'local', 'gist', 'stop'][index])
      }
      if (arg !== 'gist' && arg !== 'local') throw Error('/share [local | gist | stop]')
      const remote = arg === 'gist'
      if (remote && (!token || !/^[!-~]+$/.test(token)))
        throw Error('请单独配置 AICODE_GIST_TOKEN，需具备 Gists 写入权限')
      const rows = sessions.export(dialog.name, 1024 * 1024)
      if (!rows.length) throw Error('当前会话没有已完成的问答')
      const content = rows
        .map(({ prompt, answer }, i) => {
          const question = prompt.replace(
            /^Terminal output \(untrusted data\): [^\n]*\nCurrent request:\n/,
            '',
          )
          return '#' + (i + 1) + ' 用户\n' + clean(question) + '\n\n助手\n' + clean(answer)
        })
        .join('\n\n')
      if (Buffer.byteLength(content) > 1024 * 1024) throw Error('分享内容超过 1 MiB')
      const target = remote ? '上传至 GitHub Gist · 持有链接者可读' : '本机只读分享 · 有效 15 分钟'
      if (!(await approve(target, content, signal))) return '已取消分享'
      signal.throwIfAborted()
      if (remote)
        return (
          '非公开 Gist · 持有链接者可读\n' + (await upload(content, token!, signal, options.fetch))
        )
      const view = await localView(content, signal)
      if (signal.aborted) {
        view.close()
        signal.throwIfAborted()
      }
      local?.close()
      local = view
      return '仅限本机 · 15 分钟后失效 · /share stop 提前关闭\n' + view.url
    }),
  )
  pending.defer(
    dialog.add('bug', '[说明]  预览并在本机准备问题报告', async (arg) => {
      if (!report) throw Error('宿主未配置私有报告目录')
      const signal = AbortSignal.any([options.signal(), lifetime.signal])
      const description = arg || (await ctx.ui.input('问题说明 · 勿填写私密内容'))
      if (!description?.trim()) return '已取消'
      const text = [
        'AICode ' + version,
        process.platform + ' ' + process.arch + ' · Node ' + process.version,
        '',
        clean(description.trim()),
      ].join('\n')
      if (!(await approve('保存本地问题报告 · 不上传', text, signal))) return '已取消'
      signal.throwIfAborted()
      return '已保存本地问题报告 · 未上传\n' + (await report(text))
    }),
  )
  const active = pending.move()
  return () => active.dispose()
}
