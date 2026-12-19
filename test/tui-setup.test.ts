import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempDisposable, readFile, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { stripVTControlCharacters } from 'node:util'
import { modelInfo } from '../src/plugins/model/index.ts'

const secret = 'fixture-private-key'
const issued = 'sk-or-v1-' + 'a'.repeat(64)
const preload = String.raw`
  import { writeSync } from 'node:fs'
  const calls = [], modes = []
  Object.assign(process.stdin, { isTTY: true, isRaw: false, setRawMode(raw) {
    this.isRaw = raw
    modes.push(raw)
  } })
  Object.assign(process.stdout, { isTTY: true, columns: 110, rows: 26 })
  globalThis.fetch = async (url, init) => {
    const headers = new Headers(init.headers)
    const key = headers.get('x-api-key') ?? headers.get('authorization')?.slice(7)
    const body=JSON.parse(init.body)
    if(String(url)==='https://openrouter.ai/api/v1/auth/keys'){
      calls.push([String(url),!key&&init.redirect==='error'&&body.code_verifier?.length===43&&body.code_challenge_method==='S256'])
      if(body.code==='cancel-during-exchange'){
        writeSync(1,'PENDING')
        return new Promise((_,reject)=>init.signal.addEventListener('abort',()=>reject(init.signal.reason)))
      }
      return Response.json(body.code==='${secret}'?{key:'${issued}'}:{error:'invalid'})
    }
    calls.push([String(url), body.model, key ? key==='${issued}'?'issued':key === '${secret}' : null])
    const content = 'fixture-response ' + (key ?? '')
    return Response.json(headers.has('anthropic-version')
      ? { content: [{ type: 'text', text: content }], stop_reason: 'end_turn' }
      : { choices: [{ message: { content }, finish_reason: 'stop' }] })
  }
  process.on('exit', () => {
    const leaked = Object.values(process.env).some(value=>value==='${secret}'||value==='${issued}')
    writeSync(2, 'TRACE ' + JSON.stringify({ calls, modes, leaked }))
  })
`

type Action = [string, string]

async function cli(actions: Action[], args: string[] = [], env: NodeJS.ProcessEnv = {}, exit = 0) {
  await using home = await mkdtempDisposable(join(tmpdir(), 'aicode-setup-'))
  const child = spawn(
    process.execPath,
    [
      '--import',
      'data:text/javascript,' + encodeURIComponent(preload),
      'src/cli.ts',
      '--root',
      home.path,
      ...args,
    ],
    {
      timeout: 10000,
      windowsHide: true,
      env: { SYSTEMROOT: process.env.SYSTEMROOT, HOME: home.path, USERPROFILE: home.path, ...env },
    },
  )
  let out = '',
    pending = '',
    err = ''
  child.stdout.setEncoding('utf8').on('data', (chunk) => {
    out += chunk
    pending += chunk
    const next = actions[0]
    if (next && stripVTControlCharacters(pending).includes(next[0])) {
      pending = ''
      actions.shift()
      child.stdin.write(next[1])
    }
  })
  child.stderr.setEncoding('utf8').on('data', (chunk) => {
    err += chunk
  })
  const [code] = await once(child, 'close')
  assert.ok(!(out + err).includes(secret))
  assert.ok(!(out + err).includes(issued))
  assert.equal(code, exit, out + err)
  assert.equal(actions.length, 0)
  if (args.includes('--session')) {
    const dir = join(home.path, '.aicode')
    const files = await readdir(dir)
    assert.ok(files.some((name) => name.endsWith('.sqlite')))
    for (const name of files) assert.ok(!(await readFile(join(dir, name))).includes(secret))
  } else assert.deepEqual(await readdir(home.path), [])
  const trace = JSON.parse(err.split('TRACE ')[1]!)
  assert.equal(trace.leaked, false)
  return { out: stripVTControlCharacters(out), calls: trace.calls, modes: trace.modes }
}

const task: Action[] = [
  ['◆ aicode', 'hello\r'],
  ['fixture-response', '/exit\r'],
]
const custom: Action[] = [
  ['提供商 > ', '1\r'],
  ['模型名称', 'typo\x15modelx\x7f\r'],
  ['API 基址', 'https://GATEWAY.invalid:443/v1/\r'],
  ['输入 y 继续', 'y\r'],
]

test('an unconfigured TUI accepts a private key, masks replies and restores raw mode', async () => {
  const { out, calls, modes } = await cli(
    [...custom, ['API 密钥', '\x1b[200~' + secret + '\x1b[201~\r'], ...task],
    [],
    { LLM_API_KEY: 'ignored', LLM_API_BASE: 'https://ignored.invalid' },
  )
  assert.ok(out.indexOf('https://gateway.invalid/v1/') >= 0)
  assert.ok(out.indexOf('https://gateway.invalid/v1/') < out.indexOf('API 密钥'))
  assert.match(out, /\[redacted\]/)
  assert.deepEqual(calls, [['https://gateway.invalid/v1/chat/completions', 'model', true]])
  assert.deepEqual(modes, [true, false, true, false])
})

test('explicit setup discards existing provider and custom keys even for a keyless target', async () => {
  const result = await cli([...custom, ['API 密钥', '\r'], ...task], ['--setup', '--tui'], {
    AICODE_PROVIDER: 'deepseek',
    DEEPSEEK_API_KEY: 'previous',
    AICODE_API_KEY: 'other',
    AICODE_BASE_URL: 'https://previous.invalid',
    AICODE_MODEL: 'old',
  })
  assert.deepEqual(result.calls, [['https://gateway.invalid/v1/chat/completions', 'model', null]])
})

test('an echoed setup key is removed before an explicitly persistent session is saved', async () => {
  const result = await cli([...custom, ['API 密钥', secret + '\r'], ...task], ['--session', 'demo'])
  assert.match(result.out, /\[redacted\]/)
})

test('a custom endpoint needs confirmation and credentials require a safe transport', async () => {
  const cancelled = await cli([...custom.slice(0, 3), ['输入 y 继续', 'n\r']], [], {}, 130)
  assert.doesNotMatch(cancelled.out, /API 密钥/)
  assert.deepEqual(cancelled.calls, [])
  const bad = await cli(
    [...custom.slice(0, 2), ['API 基址', 'https://u:' + secret + '@host.invalid/\r']],
    [],
    {},
    1,
  )
  assert.doesNotMatch(bad.out, /API 密钥/)
  const plain = await cli(
    [
      ...custom.slice(0, 2),
      ['API 基址', 'http://remote.invalid\r'],
      ['输入 y 继续', 'y\r'],
      ['API 密钥', secret + '\r'],
    ],
    [],
    {},
    1,
  )
  assert.deepEqual(plain.calls, [])
  assert.deepEqual(plain.modes, [true, false])
})

test('all built-in choices use only the manually entered key and the official route', async () => {
  const choices = [
    ['OpenAI', 'my-model', 'https://api.openai.com/v1/chat/completions', 'my-model'],
    [
      '3',
      '',
      'https://api.deepseek.com/chat/completions',
      modelInfo({ DEEPSEEK_API_KEY: 'fake' }).model,
    ],
    [
      '4',
      '',
      'https://api.anthropic.com/v1/messages',
      modelInfo({ ANTHROPIC_API_KEY: 'fake' }).model,
    ],
    ['5', '', 'https://openrouter.ai/api/v1/chat/completions', 'openrouter/auto-code'],
  ] as const
  for (const [choice, model, url, expected] of choices) {
    const result = await cli(
      [
        ['提供商 > ', choice + '\r'],
        ['模型名称', model + '\r'],
        ['API 密钥', secret + '\r'],
        ...task,
      ],
      ['--setup'],
      { AICODE_BASE_URL: 'https://previous.invalid', AICODE_API_KEY: 'previous' },
    )
    assert.deepEqual(result.calls, [[url, expected, true]])
  }
})

test('setup supports headless OpenRouter OAuth without inheriting old credentials or touching storage', async () => {
  const start: Action[] = [
    ['提供商 > ', '6\r'],
    ['模型名称', '\r'],
  ]
  const login: Action = ['一次性授权码', '\x1b[200~' + secret + '\x1b[201~\r']
  const prior = {
    AICODE_PROVIDER: 'custom',
    AICODE_MODEL: 'previous',
    AICODE_API_KEY: 'old-gateway-key',
    AICODE_BASE_URL: 'https://old.invalid',
    OPENROUTER_API_KEY: 'old-service-key',
    AICODE_CREDENTIALS: 'windows',
  }
  const result = await cli([...start, login, ...task], ['--setup'], prior)
  assert.match(
    result.out,
    /https:\/\/openrouter\.ai\/auth\?code_challenge=[\w-]{43}&code_challenge_method=S256/,
  )
  assert.match(result.out, /\[redacted\]/)
  assert.deepEqual(result.calls, [
    ['https://openrouter.ai/api/v1/auth/keys', true],
    ['https://openrouter.ai/api/v1/chat/completions', 'openrouter/auto-code', 'issued'],
  ])
  const stopped = await cli(
    [...start, ['一次性授权码', 'cancel-during-exchange\r'], ['PENDING', '\x03']],
    [],
    {},
    130,
  )
  assert.equal(stopped.calls.length, 1)
  assert.deepEqual(stopped.modes, [true, false])
  const blocked = await cli(
    [...start, ['一次性授权码', 'old-gateway-key\r']],
    ['--setup'],
    prior,
    1,
  )
  assert.deepEqual(blocked.calls, [])
})

test('cancellation, oversized values and multiline input fail closed without echoing credentials', async () => {
  for (const input of [
    secret + '\x03',
    secret + '\rnext\r',
    '\x1b[200~' + secret + '\nextra\x1b[201~',
    'x'.repeat(4100) + secret + '\r',
  ]) {
    const result = await cli(
      [
        ['提供商 > ', '3\r'],
        ['模型名称', '\r'],
        ['API 密钥', input],
      ],
      [],
      {},
      input.endsWith('\x03') ? 130 : 1,
    )
    assert.deepEqual(result.calls, [])
    assert.deepEqual(result.modes, [true, false])
  }
})

test('setup requires a TUI, refuses management actions and never starts for partial configuration', async () => {
  for (const args of [
    ['--setup', '--plain'],
    ['--setup', '--undo'],
    ['--setup', 'task'],
  ]) {
    const result = await cli([], args, {}, 1)
    assert.deepEqual(result.modes, [])
  }
  const partial = await cli([], [], { AICODE_MODEL: 'only' }, 1)
  assert.deepEqual(partial.modes, [])
})
