import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { terminalModel } from '../src/cli/setup.ts'
import { interactive } from '../src/plugins/console.ts'
import { switchableModelFromEnv } from '../src/plugins/model/index.ts'
import { models } from '../src/plugins/tui/models.ts'
import { createHarness } from '../src/preset.ts'

async function setup() {
  const selector = switchableModelFromEnv(
    {
      AICODE_BASE_URL: 'http://127.0.0.1:1',
      AICODE_MODEL: 'local',
      DEEPSEEK_API_KEY: 'fake-key',
    },
    async () => assert.fail('menus must not use the network'),
  )
  const app = await createHarness({ model: selector.model, learn: false, plugins: [interactive()] })
  return {
    app,
    selector,
    command: (s: string) => app.dialog.command(s),
    [Symbol.asyncDispose]: app.fiber.dispose,
  }
}
const options = { root: process.cwd(), model: 'original', access: 'read', persistent: false }

test('model commands reuse the picker, narrow rotation, cancel safely and unregister', async () => {
  await using f = await setup()
  let match = 'deepseek/deepseek-v4-pro'
  const ui = {
    async select(_title: string, labels: readonly string[]) {
      const i = labels.findIndex((label) => label.includes(match))
      return i < 0 ? undefined : i
    },
    async input() {
      return 'custom/local,deepseek/deepseek-v4-pro'
    },
  }
  const menu = models(f.app, ui, {
    ...options,
    models: f.selector.models,
    switchModel: () => assert.fail(),
  })
  menu.register()
  assert.match(await f.command('/model'), /deepseek-v4-pro/)
  assert.match(menu.model, /deepseek-v4-pro/)
  match = 'unknown'
  await f.command('/model')
  assert.match(menu.model, /deepseek-v4-pro/)
  await f.command('/scoped-models')
  assert.match(await f.command('/model next'), /local/)
  assert.match(await f.command('/model previous'), /deepseek-v4-pro/)
  await f.command('/thinking next')
  assert.equal(f.selector.models.snapshot().thinking, 'off')
  await f.command('/thinking high')
  assert.match(menu.model, /high/)
  await f.command('/model default')
  assert.match(menu.model, /local/)
  menu.dispose()
  assert(!f.app.dialog.commands().includes('/model'))
})

test('session keys use secret input only and remain masked after logout even by existing stream filters', async (t) => {
  const config = {
    AICODE_PROVIDER: 'custom',
    AICODE_MODEL: 'local',
    AICODE_BASE_URL: 'http://127.0.0.1:1',
    AICODE_API_KEY: 'startup-only-key',
  }
  for (const [k, v] of Object.entries(config)) {
    const original = process.env[k]
    t.after(() => {
      if (original === undefined) delete process.env[k]
      else process.env[k] = original
    })
    process.env[k] = v
  }
  const selector = await terminalModel()
  const filter = selector.filter!()
  process.env.AICODE_API_KEY = 'replaced-key'
  assert.equal(selector.filter().mask(config.AICODE_API_KEY), '[redacted]')
  const secret = 'login-fixture-key'
  await using f = await setup()
  const ui = {
    async input(_title: string, options?: { secret?: boolean }) {
      assert.equal(options?.secret, true)
      return secret
    },
    async select() {
      return undefined
    },
  }
  const menu = models(f.app, ui, { ...options, models: selector.models })
  menu.register()
  await assert.rejects(f.command('/login custom'))
  await assert.rejects(f.command('/login deepseek key-on-command-line'))
  const result = await f.command('/login deepseek')
  assert(!result.includes(secret))
  assert.match(menu.model, /deepseek/)
  assert.equal(filter.chunk('login-fixture-') + filter.chunk('key') + filter.chunk(), '[redacted]')
  await f.command('/logout deepseek')
  assert.equal(filter.mask(secret), '[redacted]')
  assert(process.env.DEEPSEEK_API_KEY !== secret)
  menu.dispose()
})

test('persistent credentials require explicit flags, failed storage retains memory only', async () => {
  await using f = await setup()
  const saved = new Map<string, string>()
  let key = 'session-fixture-key'
  const menu = models(
    f.app,
    {
      async select() {
        return undefined
      },
      async input(_, opts) {
        assert(opts?.secret)
        return key
      },
    },
    { ...options, models: f.selector.models },
    undefined,
    undefined,
    {
      async save(id, value) {
        if (id === 'anthropic') throw Error('private-storage-failure')
        saved.set(id, value)
      },
      async remove(id) {
        saved.delete(id)
      },
    },
  )
  menu.register()
  await f.command('/login openai')
  assert(!saved.size)
  await f.command('/login openai --save')
  assert.equal(saved.get('openai'), key)
  await f.command('/logout openai')
  assert(saved.has('openai'))
  await f.command('/logout openai --forget')
  assert(!saved.size)
  key = 'other-provider-key'
  assert.match(await f.command('/login anthropic --save'), /未保存/)
  assert.match(menu.model, /anthropic/)
  menu.dispose()
})

test('llama picker lists without mutation, requires a separate choice to load, and switches only on use', async () => {
  await using f = await setup()
  let status = 'unloaded'
  let posts = 0
  const { models: controls } = switchableModelFromEnv(
    {
      AICODE_BASE_URL: 'http://127.0.0.1:1',
      AICODE_MODEL: 'start',
      AICODE_LLAMA_URL: 'http://localhost:8888',
    },
    async (url, init) => {
      assert.equal(new URL(String(url)).hostname, '127.0.0.1')
      if (init?.method === 'GET')
        return Response.json({ data: [{ id: 'tool-box', status: { value: status } }] })
      posts++
      status = status === 'loaded' ? 'unloaded' : 'loaded'
      return Response.json({ success: true })
    },
  )
  const choices = [0, undefined, 0, 1]
  const signal = new AbortController()
  const menu = models(
    f.app,
    {
      async select() {
        return choices.shift()
      },
      async input() {
        return undefined
      },
    },
    { ...options, models: controls },
    () => signal.signal,
  )
  menu.register()
  assert.match(await f.command('/llama list'), /tool-box/)
  await f.command('/llama')
  assert.equal(posts, 0)
  await f.command('/llama')
  assert.equal(posts, 1)
  assert.equal(menu.model, 'custom/start')
  await f.command('/llama use tool-box')
  assert.equal(menu.model, 'llama/tool-box')
  await f.command('/llama unload tool-box')
  assert.equal(menu.model, '未选择')
  signal.abort()
  await assert.rejects(f.command('/llama load tool-box'))
  assert.equal(posts, 2)
  menu.dispose()
})

test('OpenRouter CLI OAuth uses a fresh PKCE challenge, hidden code entry and a pinned exchange and chat endpoint', async () => {
  await using f = await setup()
  const code = 'one-use-authorization-code'
  const key = 'sk-or-v1-' + 'a'.repeat(64)
  let copied = ''
  const calls: string[] = []
  const selector = switchableModelFromEnv(
    {
      AICODE_BASE_URL: 'http://127.0.0.1:8080',
      AICODE_API_KEY: 'unrelated-credential',
      AICODE_MODEL: 'local',
    },
    async (url, init) => {
      const req = new Request(url, init)
      calls.push(req.url)
      assert.equal(req.redirect, 'error')
      const body = await req.json()
      if (req.url.endsWith('/auth/keys')) {
        const auth = new URL(copied)
        assert.equal(auth.origin + auth.pathname, 'https://openrouter.ai/auth')
        assert(!auth.searchParams.has('callback_url'))
        assert(!auth.searchParams.has('code_verifier'))
        assert(!req.headers.has('authorization'))
        assert.equal(auth.searchParams.get('code_challenge_method'), 'S256')
        assert.equal(body.code, code)
        assert.equal(body.code_challenge_method, 'S256')
        assert.equal(
          createHash('sha256').update(body.code_verifier).digest('base64url'),
          auth.searchParams.get('code_challenge'),
        )
        return Response.json({ key })
      }
      assert.equal(req.headers.get('authorization'), 'Bearer ' + key)
      assert.equal(body.model, 'openrouter/auto-code')
      assert.deepEqual(body.reasoning, { effort: 'medium' })
      return Response.json({ choices: [{ message: { content: 'done' }, finish_reason: 'stop' }] })
    },
  )
  const menu = models(
    f.app,
    {
      async select() {
        return undefined
      },
      async input(_, options) {
        assert(options?.secret)
        return code
      },
      async custom(panel) {
        panel.key({ name: 'c' })
        assert(panel.render(90, 12).join('').includes('openrouter.ai'))
        return panel.key({ name: 'return' })
      },
    },
    { ...options, models: selector.models },
    undefined,
    (url) => {
      copied = url
      return 'copied'
    },
  )
  menu.register()
  await assert.rejects(f.command('/login deepseek --oauth'))
  const reply = await f.command('/login openrouter --oauth')
  assert.match(reply, /openrouter/)
  assert(!reply.includes(key) && !reply.includes(code))
  assert(!JSON.stringify(selector.models.snapshot()).includes(key))
  await f.command('/thinking medium')
  await selector.model.complete({
    messages: [{ role: 'user', content: 'hi' }],
    signal: new AbortController().signal,
    tools: [],
    maxTokens: 8,
    onText() {},
  })
  assert.deepEqual(calls, [
    'https://openrouter.ai/api/v1/auth/keys',
    'https://openrouter.ai/api/v1/chat/completions',
  ])
  menu.dispose()
})
