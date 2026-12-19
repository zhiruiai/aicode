import assert from 'node:assert/strict'
import test from 'node:test'
import { modelInfo, switchableModelFromEnv } from '../src/plugins/model/index.ts'

const local = {
  AICODE_PROVIDER: 'llama',
  AICODE_LLAMA_URL: 'http://127.0.0.1:8080/v1/',
  AICODE_MODEL: 'org/coder:Q4',
}

test('llama requires an explicit loopback URL and does not inherit unrelated credentials or autoload', async () => {
  for (const url of [
    '',
    'http://localhost.example.org',
    'https://example.org',
    'http://127.0.0.1/other',
    'http://localhost@127.0.0.1',
    'http://[::1]/?autoload=true',
    'http://localhost:99999',
  ])
    assert.throws(() => modelInfo({ ...local, AICODE_LLAMA_URL: url }), /AICODE_LLAMA_URL/)
  const { model } = switchableModelFromEnv(
    { ...local, AICODE_API_KEY: 'gateway-only', OPENAI_API_KEY: 'vendor-only' },
    async (url, init) => {
      const req = new Request(url, init)
      assert.equal(req.url, 'http://127.0.0.1:8080/v1/chat/completions?autoload=false')
      assert.equal(req.redirect, 'error')
      assert(!req.headers.has('authorization'))
      assert.equal((await req.json()).model, local.AICODE_MODEL)
      return Response.json({ choices: [{ message: { content: 'local' }, finish_reason: 'stop' }] })
    },
  )
  const answer = await model.complete({
    messages: [{ role: 'user', content: 'hello' }],
    tools: [],
    maxTokens: 8,
    signal: new AbortController().signal,
    onText() {},
  })
  assert.equal(answer.content, 'local')
})

test('router operations use an authenticated, fresh catalogue and only an explicit operation mutates it', async () => {
  const env = {
    ...local,
    AICODE_PROVIDER: 'deepseek',
    AICODE_MODEL: 'deepseek-flash',
    AICODE_LLAMA_API_KEY: 'dedicated-router-key',
    DEEPSEEK_API_KEY: 'private-cloud-key',
    AICODE_LLAMA_URL: 'http://[::1]:8088',
  }
  const calls: string[] = []
  const name = 'org/coder:Q4'
  let status = 'unloaded'
  const { models } = switchableModelFromEnv(env, async (url, init) => {
    const req = new Request(url, init)
    assert.equal(req.headers.get('authorization'), 'Bearer dedicated-router-key')
    assert.equal(req.redirect, 'error')
    assert.equal(new URL(req.url).origin, 'http://[::1]:8088')
    calls.push(req.method + ' ' + req.url.slice(new URL(req.url).origin.length))
    if (req.method === 'GET')
      return Response.json({
        data: [
          {
            id: name,
            status: { value: status, args: ['private-directory'] },
            path: 'private-file',
          },
        ],
      })
    assert.deepEqual(await req.json(), { model: name })
    status = status === 'loaded' ? 'unloaded' : 'loaded'
    return Response.json({ success: true })
  })
  env.AICODE_LLAMA_URL = 'https://elsewhere.invalid'
  assert.equal(calls.length, 0)
  const { llama } = models
  assert.deepEqual(await llama.list(), [{ id: name, status: 'unloaded' }])
  await assert.rejects(llama.run('use', name))
  await assert.rejects(llama.run('load', 'not-listed'))
  assert.equal(models.snapshot().current, 'deepseek/deepseek-flash')
  await llama.run('load', name)
  assert.equal(models.snapshot().current, 'deepseek/deepseek-flash')
  await llama.run('use', name)
  assert.equal(models.snapshot().current, 'llama/' + name)
  await llama.run('unload', name)
  assert.equal(models.snapshot().current, '')
  assert.deepEqual(
    calls.filter((c) => c.startsWith('POST')),
    ['POST /models/load', 'POST /models/unload?wait=1'],
  )
  assert(calls.filter((c) => c.startsWith('GET')).every((c) => c === 'GET /models'))
  models.logout('llama')
  const n = calls.length
  await assert.rejects(llama.list(), /AICODE_LLAMA_URL/)
  assert.throws(() => models.select('llama/' + name))
  assert.equal(calls.length, n)
})

test('router never posts from malformed or ambiguous catalogues, follows no redirects and hides server errors', async () => {
  const id = local.AICODE_MODEL
  const entry = { id, status: { value: 'unloaded' } }
  const secret = 'private-server-error'
  const responses = [
    Response.json({ data: [entry, entry] }),
    Response.json({ data: [{ ...entry, id: 'unsafe\nname' }] }),
    Response.json({ data: [{ ...entry, id: secret }] }),
    Response.redirect('https://elsewhere.invalid'),
    Response.json({ error: secret }, { status: 503 }),
    new Response('x'.repeat(1024 * 1024 + 1)),
  ]
  let posts = 0
  const { models } = switchableModelFromEnv(
    { ...local, AICODE_LLAMA_API_KEY: secret },
    async (_url, init) => {
      assert.equal(init?.redirect, 'error')
      if (init?.method === 'POST') posts++
      return responses.shift()!
    },
  )
  const count = responses.length
  for (let i = 0; i < count; i++)
    await assert.rejects(
      models.llama.run('load', id),
      (err) => err instanceof Error && !err.message.includes(secret),
    )
  assert.equal(posts, 0)
  assert(!responses.length)
})
