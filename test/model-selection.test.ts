import assert from 'node:assert/strict'
import test from 'node:test'
import { modelInfo, switchableModelFromEnv } from '../src/plugins/model/index.ts'

const request = {
  messages: [{ role: 'user', content: 'hi' }] as const,
  tools: [],
  maxTokens: 128,
  onText() {},
  signal: new AbortController().signal,
}
function fixture(env: NodeJS.ProcessEnv) {
  const sent: Request[] = []
  const selector = switchableModelFromEnv(env, async (url, init) => {
    const req = new Request(url, init)
    sent.push(req)
    if (req.headers.has('anthropic-version'))
      return Response.json({ content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' })
    return Response.json({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] })
  })
  return { ...selector, sent, ask: () => selector.model.complete(request) }
}

test('provider-qualified choices pin startup credentials, protocols and endpoints, including in-flight calls', async () => {
  const env = {
    AICODE_BASE_URL: 'https://fixed.invalid/v1',
    AICODE_API_KEY: 'custom-key',
    AICODE_MODEL: 'org/code',
    ANTHROPIC_API_KEY: 'messages-key',
    DEEPSEEK_API_KEY: 'deepseek-key',
  }
  const { models, sent, ask } = fixture(env)
  env.AICODE_BASE_URL = 'https://changed.invalid'
  env.ANTHROPIC_API_KEY = 'changed-key'
  const first = ask()
  models.select('anthropic/claude-sonnet-5-5')
  await first
  await ask()
  assert.throws(() => models.select('openai/gpt-5.4'))
  assert.throws(() => models.select('https://other.invalid/target'))
  assert.equal(models.snapshot().current, 'anthropic/claude-sonnet-5-5')
  models.select('deepseek/deepseek-v4-pro')
  await ask()
  models.select('')
  await ask()
  assert.deepEqual(
    sent.map((r) => [r.url, r.headers.get('authorization'), r.headers.get('x-api-key')]),
    [
      ['https://fixed.invalid/v1/chat/completions', 'Bearer custom-key', null],
      ['https://api.anthropic.com/v1/messages', null, 'messages-key'],
      ['https://api.deepseek.com/chat/completions', 'Bearer deepseek-key', null],
      ['https://fixed.invalid/v1/chat/completions', 'Bearer custom-key', null],
    ],
  )
  assert.doesNotMatch(JSON.stringify(models.snapshot()), /-key|https:/)
})

test('scoped rotation is ordered, reversible and atomic, without fetching a provider catalogue', () => {
  const { models, sent } = fixture({
    AICODE_MODEL: 'local',
    AICODE_BASE_URL: 'http://127.0.0.1:8000',
    OPENAI_API_KEY: 'openai-token',
    AICODE_MODELS: 'local,org/code,openai/gpt-5.4,local',
  })
  const initial = models.snapshot()
  assert.deepEqual(initial.scope, ['custom/local', 'custom/org/code', 'openai/gpt-5.4'])
  assert(initial.available.includes('openai/gpt-5.4-mini'))
  assert(!initial.available.some((name) => name.startsWith('deepseek/')))
  models.cycle(-1)
  assert.equal(models.snapshot().current, 'openai/gpt-5.4')
  models.cycle()
  assert.equal(models.snapshot().current, 'custom/local')
  models.scope(['custom/other', 'custom/local'])
  assert.throws(() => models.scope(['custom/other', 'deepseek/unavailable']))
  models.cycle()
  assert.equal(models.snapshot().current, 'custom/other')
  models.scope([])
  assert.deepEqual(models.snapshot().scope, [])
  assert.equal(sent.length, 0)
})

test('thinking is vendor aware and remembered per model, with no wire changes at default', async () => {
  const { models, ask, sent } = fixture({
    AICODE_PROVIDER: 'deepseek',
    DEEPSEEK_API_KEY: 'd',
    ANTHROPIC_API_KEY: 'a',
    OPENAI_API_KEY: 'o',
    AICODE_THINKING: 'low',
  })
  async function body() {
    await ask()
    return JSON.parse(await sent.at(-1)!.text())
  }
  assert.equal((await body()).reasoning_effort, 'low')
  models.think('off')
  assert.deepEqual((await body()).thinking, { type: 'disabled' })
  assert.throws(() => models.think('unsupported'))
  assert.equal(models.snapshot().thinking, 'off')
  models.select('anthropic/claude-sonnet-5-5')
  assert.equal((await body()).output_config, undefined)
  models.think('max')
  assert.deepEqual((await body()).output_config, { effort: 'max' })
  models.select('openai/gpt-5.4')
  assert(models.snapshot().levels.includes('xhigh'))
  models.think('xhigh')
  assert.equal((await body()).reasoning_effort, 'xhigh')
  models.think('off')
  assert.equal((await body()).reasoning_effort, 'none')
  models.think('default')
  assert.equal((await body()).reasoning_effort, undefined)
  models.select('')
  assert.equal(models.snapshot().thinking, 'off')
})

test('session login cannot reuse another target’s key, and logout removes every stale route', async () => {
  const env = {
    AICODE_BASE_URL: 'https://fixed.invalid/v1',
    AICODE_MODEL: 'local',
    AICODE_API_KEY: 'gateway-secret',
  }
  const { models, ask, sent } = fixture(env)
  assert.throws(() => models.login('custom', 'other-credential'))
  assert.throws(() => models.login('anthropic', 'gateway-secret'))
  assert.throws(() => models.login('openai', 'bad\nkey'))
  assert.equal(models.snapshot().current, 'custom/local')
  models.login('deepseek', 'vendor-secret')
  assert.deepEqual(models.snapshot().providers.sort(), ['custom', 'deepseek'])
  assert.equal(sent.length, 0)
  await ask()
  assert.equal(sent[0]!.headers.get('authorization'), 'Bearer vendor-secret')
  models.scope(['deepseek/deepseek-flash', 'custom/local'])
  models.logout('deepseek')
  await assert.rejects(ask(), /active model/i)
  assert.throws(() => models.login('openai', 'vendor-secret'))
  assert.throws(() => models.select('deepseek/other'))
  assert.throws(() => models.select('custom/vendor-secret'))
  assert.deepEqual(models.snapshot().scope, ['custom/local'])
  models.cycle()
  await ask()
  assert.equal(sent[1]!.headers.get('authorization'), 'Bearer gateway-secret')
  models.logout('custom')
  assert.throws(() => models.select(''))
  assert.throws(() => models.cycle())
  assert.deepEqual(models.snapshot().available, [])
  assert.deepEqual(Object.keys(env).sort(), ['AICODE_API_KEY', 'AICODE_BASE_URL', 'AICODE_MODEL'])
})

test('a pinned official endpoint uses its own effort protocol with the custom credential', async () => {
  const { models, ask, sent } = fixture({
    AICODE_BASE_URL: 'https://api.deepseek.com/v1',
    AICODE_MODEL: 'deepseek-v4-pro',
    AICODE_API_KEY: 'pinned-credential',
    DEEPSEEK_API_KEY: 'other-credential',
    AICODE_THINKING: 'max',
  })
  assert.equal(models.snapshot().current, 'custom/deepseek-v4-pro')
  assert(!models.snapshot().levels.includes('medium'))
  assert(models.snapshot().levels.includes('max'))
  await ask()
  assert.equal(sent[0]!.headers.get('authorization'), 'Bearer pinned-credential')
  assert.equal(JSON.parse(await sent[0]!.text()).reasoning_effort, 'max')
})

test('startup labels reject accidental credentials before the first render', () => {
  const config = {
    AICODE_MODEL: 'org/private-credential',
    AICODE_BASE_URL: 'http://127.0.0.1:9000',
    ANTHROPIC_API_KEY: 'private-credential',
  }
  for (const read of [modelInfo, switchableModelFromEnv])
    assert.throws(() => read(config), /^Error: Invalid model name$/)
})
