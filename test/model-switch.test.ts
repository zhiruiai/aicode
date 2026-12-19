import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import test from 'node:test'
import { promisify } from 'node:util'
import { modelFromEnv, modelInfo, switchableModelFromEnv } from '../src/plugins/model/index.ts'

const request = {
  messages: [{ role: 'user', content: 'hi' }] as const,
  tools: [],
  signal: new AbortController().signal,
  maxTokens: 19,
  onText() {},
}

test('model switching pins the provider, target, credentials and transport to startup', async () => {
  const env: NodeJS.ProcessEnv = {
    AICODE_BASE_URL: 'https://local.invalid/v1',
    AICODE_MODEL: 'original',
    AICODE_API_KEY: 'fixture',
  }
  const names: string[] = []
  const fetch: typeof globalThis.fetch = async (url, init) => {
    assert.equal(String(url), 'https://local.invalid/v1/chat/completions')
    assert.equal(init?.redirect, 'error')
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer fixture')
    const body = JSON.parse(String(init?.body))
    assert.equal(body.max_tokens, 19)
    names.push(body.model)
    return Response.json({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] })
  }
  const fixed = modelFromEnv(env, fetch)
  const selector = switchableModelFromEnv(env, fetch)
  assert.equal(selector.initial, modelInfo(env).model)
  const pending = selector.model.complete(request)
  Object.assign(env, {
    AICODE_PROVIDER: 'anthropic',
    AICODE_MODEL: 'different',
    ANTHROPIC_API_KEY: 'other-provider',
    AICODE_API_KEY: 'replaced',
    AICODE_BASE_URL: 'https://changed.invalid',
  })
  assert.equal(selector.switchModel('org/coder:1'), 'org/coder:1')
  for (const invalid of ['   ', 'bad\nname', 'bad\u202ename']) {
    assert.throws(() => selector.switchModel(invalid), /Invalid model name/)
  }
  await pending
  await selector.model.complete(request)
  selector.switchModel('https://elsewhere.invalid/name')
  await selector.model.complete(request)
  await fixed.complete(request)
  assert.equal(selector.switchModel(''), 'original')
  await selector.model.complete(request)
  assert.deepEqual(names, [
    'original',
    'org/coder:1',
    'https://elsewhere.invalid/name',
    'original',
    'original',
  ])
})

test('switching keeps the Messages protocol and restores its implicit default', async () => {
  const env = { ANTHROPIC_API_KEY: 'fixture' }
  const selector = switchableModelFromEnv(env, async (url, init) => {
    assert.equal(String(url), 'https://api.anthropic.com/v1/messages')
    const headers = new Headers(init?.headers)
    assert.equal(headers.get('x-api-key'), 'fixture')
    assert.equal(headers.get('authorization'), null)
    assert.equal(JSON.parse(String(init?.body)).model, 'alternate')
    return Response.json({ content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' })
  })
  selector.switchModel('alternate')
  assert.equal((await selector.model.complete(request)).content, 'ok')
  assert.equal(selector.switchModel(''), modelInfo(env).model)
})

test('CLI TUI uses the selected model and restores the startup name on /model default', async () => {
  const fixture = String.raw`
    import { PassThrough } from 'node:stream'
    const input = Object.assign(new PassThrough(), { isTTY: true, isRaw: false, setRawMode() {} })
    const output = Object.assign(new PassThrough(), { isTTY: true, columns: 100, rows: 26 })
    const report = process.stdout
    Object.defineProperty(process, 'stdin', { value: input })
    Object.defineProperty(process, 'stdout', { value: output })
    const seen = []
    globalThis.fetch = async (url, init) => {
      seen.push(JSON.parse(init.body).model)
      globalThis.fetch = async () => { throw Error('Transport changed') }
      const message = { content: 'reply-' + seen.length }
      return Response.json({ choices: [{ message, finish_reason: 'stop' }] })
    }
    const actions = [
      ['initial-name', '/model next-name'],
      ['next-name', 'task one'],
      ['reply-1', '/model default'],
      ['initial-name', 'task two'],
      ['reply-2', '/exit'],
    ]
    output.setEncoding('utf8').on('data', patch => {
      if (!actions.length || !patch.includes(actions[0][0])) return
      const [, command] = actions.shift()
      setImmediate(() => input.write(command + '\r'))
    })
    process.once('beforeExit', () => report.write(JSON.stringify(seen)))
  `
  const { stdout } = await promisify(execFile)(
    process.execPath,
    ['--import', 'data:text/javascript,' + encodeURIComponent(fixture), 'src/cli.ts', '--tui'],
    {
      timeout: 12000,
      env: {
        SYSTEMROOT: process.env.SYSTEMROOT,
        AICODE_BASE_URL: 'http://127.0.0.1:1',
        AICODE_MODEL: 'initial-name',
      },
    },
  )
  assert.deepEqual(JSON.parse(stdout), ['next-name', 'initial-name'])
})
