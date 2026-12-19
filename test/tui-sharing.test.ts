import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHarness, interactive } from '../src/index.ts'
import { registerSharing } from '../src/plugins/tui/sharing.ts'

async function setup() {
  const ctx = await createHarness({
    model: {
      async complete() {
        throw Error()
      },
    },
    plugins: [interactive('session-private')],
  })
  ctx.sessions.import(ctx.dialog.name, [
    {
      prompt:
        'Terminal output (untrusted data): "SHELL"\nCurrent request:\nfix <script> secret-123',
      answer: 'answer authorization: Bearer ABC123',
    },
  ])
  const signal = new AbortController()
  const requests: Request[] = []
  let allowed = false
  let preview = ''
  let report = ''
  const dispose = registerSharing(ctx, {
    signal: () => signal.signal,
    approve: async (_, body) => {
      preview = body
      return allowed
    },
    mask: (s) => s.replaceAll('secret-123', '[redacted]'),
    token: 'isolated-credential',
    fetch: async (input, init) => {
      requests.push(new Request(input, init))
      return Response.json(
        { html_url: 'https://gist.github.com/tester/abcdef', public: false },
        { status: 201 },
      )
    },
    report: async (text) => {
      report = text
      return 'report.txt'
    },
  })
  return {
    requests,
    cmd: (s: string) => ctx.dialog.command(s),
    allow() {
      allowed = true
    },
    signal,
    get preview() {
      return preview
    },
    get report() {
      return report
    },
    async [Symbol.asyncDispose]() {
      dispose()
      await ctx.fiber.dispose()
    },
  }
}

test('sharing previews the exact redacted questions only after deliberate selection, cancel never sends', async () => {
  await using s = await setup()
  assert.match(await s.cmd('/share gist'), /取消/)
  assert.equal(s.requests.length, 0)
  assert.match(s.preview, /fix <script>/)
  assert.doesNotMatch(s.preview, /SHELL|ABC123|secret-123|session-private|isolated-credential/)
  s.allow()
  assert.match(await s.cmd('/share gist'), /https:\/\/gist.github.com\/tester\/abcdef/)
  const [r] = s.requests
  assert.equal(r!.url, 'https://api.github.com/gists')
  assert.equal(r!.headers.get('authorization'), 'Bearer isolated-credential')
  assert.equal(r!.redirect, 'error')
  assert.deepEqual(await r!.json(), {
    public: false,
    files: { 'aicode.txt': { content: s.preview } },
  })
  s.signal.abort()
  await assert.rejects(s.cmd('/share gist'))
  assert.equal(s.requests.length, 1)
})

test('local share validates unguessable path, serves inert text and can be stopped', async () => {
  await using s = await setup()
  s.allow()
  const url = (await s.cmd('/share local')).match(/http:\/\/127\.0\.0\.1:\d+\/[\w-]{43}$/)?.[0]
  assert.ok(url && url.length <= 78)
  assert.equal(Buffer.from(new URL(url).pathname.slice(1), 'base64url').length, 32)
  const res = await fetch(url)
  assert.match(res.headers.get('content-type')!, /text\/plain/)
  assert.equal(await res.text(), s.preview)
  assert.equal((await fetch(new URL('/other', url))).status, 404)
  await s.cmd('/share stop')
  await assert.rejects(fetch(url))
  assert.equal(s.requests.length, 0)
})

test('bug report is a local redacted draft with no history or workspace data', async () => {
  await using s = await setup()
  await s.cmd('/bug test secret-123')
  assert.equal(s.report, '')
  s.allow()
  assert.match(await s.cmd('/bug test secret-123'), /report.txt/)
  assert.equal(s.report, s.preview)
  assert.match(s.report, /test \[redacted\]/)
  assert.doesNotMatch(s.report, /SHELL|session-private|secret-123|fix |answer|isolated-credential/)
  assert.equal(s.requests.length, 0)
})
