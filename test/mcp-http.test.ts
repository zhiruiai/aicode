import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import {
  boot,
  interactive,
  database,
  sessions,
  permissions,
  toolkit,
  mcp,
  mcpConfig,
} from '../src/index.ts'
import { registerMcp } from '../src/plugins/tui/mcp.ts'

test('HTTP MCP is scoped by login, keeps the negotiated session and hides disabled tools across reconnects', async () => {
  const token = 'test-session-key'
  const events: string[] = []
  const server = createServer(async (req, res) => {
    assert.equal(req.headers.authorization, 'Bearer ' + token)
    if (req.method === 'DELETE') {
      events.push('delete')
      res.writeHead(204).end()
      return
    }
    let raw = ''
    for await (const chunk of req) raw += chunk
    const { id, method } = JSON.parse(raw)
    events.push(method)
    if (method === 'initialize') {
      res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'id1' })
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id,
          result: { protocolVersion: '2025-11-25', capabilities: { tools: {} } },
        }),
      )
      return
    }
    assert.equal(req.headers['mcp-session-id'], 'id1')
    assert.equal(req.headers['mcp-protocol-version'], '2025-11-25')
    if (method === 'notifications/initialized') {
      res.writeHead(202).end()
      return
    }
    const result =
      method === 'tools/list'
        ? {
            tools: ['echo', 'forbidden'].map((name) => ({ name, inputSchema: { type: 'object' } })),
          }
        : { content: [{ type: 'text', text: 'hello ' + token }] }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write('event: message\ndata: {"jsonrpc":"2.0","method":"notifications/progress"}\n\n')
    res.end('data: ' + JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n\n')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  await using _server = server
  const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/mcp'
  const ctx = await boot([
    database(),
    sessions,
    permissions({ exec: true }),
    toolkit(),
    interactive(),
    mcp({ name: 'remote', url, auth: 'bearer', root: process.cwd(), tools: ['echo'] }),
  ])
  const choices: string[] = []
  const dispose = registerMcp(ctx, {
    async select(title, labels) {
      assert.doesNotMatch(title + labels.join(' '), /test-session-key/)
      const name = choices.shift()
      if (!name) return
      const index = labels.findIndex((x) => x.includes(name))
      assert.notEqual(index, -1)
      return index
    },
    async input(label, options) {
      assert.match(label, /127\.0\.0\.1/)
      assert.equal(options?.secret, true)
      return token
    },
  })
  const change = (...values: string[]) => {
    choices.push('remote', ...values)
    return ctx.dialog.command('/mcp')
  }
  const specs = () => ctx.tools.specs().map((x) => x.name)
  try {
    assert.deepEqual(events, [])
    await change('登录')
    assert.deepEqual(specs(), ['mcp__remote__echo'])
    const [r] = await ctx.tools.batch(
      [{ name: specs()[0]!, arguments: '{}', id: '1' }],
      AbortSignal.timeout(2000),
    )
    assert.equal(r?.content, 'hello [redacted]')
    await change('可见', 'echo')
    assert.deepEqual(specs(), [])
    await change('重连')
    assert.deepEqual(specs(), [])
    await change('可见', 'echo')
    assert.deepEqual(specs(), ['mcp__remote__echo'])
    await change('退出登录')
    assert.deepEqual(specs(), [])
    assert.equal(events.filter((x) => x === 'delete').length, 2)
  } finally {
    dispose()
    await ctx.fiber.dispose()
  }
})

test('remote MCP rejects credentials in configuration and non-local HTTP', () => {
  for (const url of [
    'http://remote.invalid/mcp',
    'https://u:p@example.com/mcp',
    'file:///tmp/mcp',
    'https://example.org/mcp?k=bad',
  ])
    assert.equal(mcpConfig.safeParse({ name: 'remote', url, tools: ['echo'] }).success, false)
  assert.equal(
    mcpConfig.safeParse({ url: 'https://example.org/', name: 'bad', tools: ['echo'], token: 'bad' })
      .success,
    false,
  )
})

test('explicit OAuth endpoints use a loopback state check, PKCE and the exact MCP resource', async () => {
  const { authorize } = await import('../src/plugins/mcp/oauth.ts')
  const { createHash } = await import('node:crypto')
  const config = {
    authorizationEndpoint: 'https://id.example.org/authorize',
    tokenEndpoint: 'https://id.example.org/token',
    clientId: 'aicode',
  }
  const resource = 'https://tools.example.org/mcp'
  let opened: URL
  const reply = Promise.withResolvers<void>()
  const authorization = authorize(
    resource,
    config,
    (link) => {
      opened = new URL(link)
      void (async () => {
        const query = opened.searchParams
        assert.equal(query.get('code_challenge_method'), 'S256')
        assert.equal(query.get('resource'), resource)
        const target = new URL(query.get('redirect_uri')!)
        assert.equal(target.hostname, '127.0.0.1')
        target.searchParams.set('state', 'wrong')
        assert.equal((await fetch(target)).status, 400)
        target.searchParams.set('state', query.get('state')!)
        target.searchParams.set('code', 'grant')
        assert.equal((await fetch(target)).status, 200)
      })().then(reply.resolve, reply.reject)
    },
    AbortSignal.timeout(5000),
    async (url, init) => {
      assert.equal(url, config.tokenEndpoint)
      assert.equal(init!.redirect, 'error')
      const data = init!.body as URLSearchParams
      assert.equal(data.get('code'), 'grant')
      assert.equal(data.get('resource'), resource)
      assert.equal(data.get('redirect_uri'), opened.searchParams.get('redirect_uri'))
      assert.equal(
        createHash('sha256').update(data.get('code_verifier')!).digest('base64url'),
        opened.searchParams.get('code_challenge'),
      )
      return Response.json({ access_token: 'session-only', token_type: 'Bearer' })
    },
  )
  const [value] = await Promise.all([authorization, reply.promise])
  assert.equal(value, 'session-only')
  assert.equal(
    mcpConfig.safeParse({
      url: resource,
      name: 'remote',
      tools: ['echo'],
      auth: { ...config, tokenEndpoint: 'https://other.invalid/token' },
    }).success,
    false,
  )
  const stop = new AbortController()
  await assert.rejects(
    authorize(resource, config, () => stop.abort(), stop.signal),
    { name: 'AbortError' },
  )
})
