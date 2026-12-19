import assert from 'node:assert/strict'
import { PassThrough, Readable } from 'node:stream'
import test from 'node:test'
import type { Model } from '../src/contracts.ts'
import { boot, provide } from '../src/core/index.ts'
import { agent } from '../src/plugins/agent.ts'
import { contextWindow } from '../src/plugins/context.ts'
import { serveRpc } from '../src/plugins/rpc.ts'
import { database, sessions } from '../src/plugins/state.ts'
import { permissions, register, toolkit } from '../src/plugins/tools.ts'

const request = (id: number | undefined, method: string, params?: object) => ({
  jsonrpc: '2.0',
  id,
  method,
  params,
})
const frame = (value: unknown) => JSON.stringify(value) + '\n'

async function fixture(model: Model) {
  const app = await boot([
    provide('model', model),
    database(),
    sessions,
    permissions(),
    toolkit(),
    contextWindow(),
    agent(),
    register('fixture', [
      {
        name: 'read',
        access: 'read',
        description: 'sensitive metadata',
        parameters: {},
        async execute() {
          return 'private content'
        },
      },
    ]),
  ])
  async function serve(chunks: (Buffer | string)[], defaultSession?: string) {
    const out = new PassThrough()
    let data = ''
    out.on('data', (chunk) => {
      data += chunk
    })
    await serveRpc(app, Readable.from(chunks), out, new AbortController().signal, defaultSession)
    return data
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line))
  }
  return { app, serve, [Symbol.asyncDispose]: app.fiber.dispose }
}

test('RPC preserves split UTF-8, drains a pending run on EOF and sends only public progress', async () => {
  await using f = await fixture({
    async complete({ messages, onText }) {
      onText('private partial')
      if (messages.at(-1)?.role === 'tool')
        return { content: '完成', reasoning: 'private reasoning', calls: [] }
      return {
        content: '',
        calls: [{ name: 'read', id: 'x', arguments: '{"path":"private argument"}' }],
      }
    },
  })
  const data = Buffer.from(frame(request(1, 'run', { prompt: '请求' })))
  const start = data.indexOf('请') + 1
  const responses = await f.serve([data.subarray(0, start), data.subarray(start)], 'work')
  assert.equal(responses.at(-1)?.result.answer, '完成')
  assert.equal(responses.at(-1)?.id, 1)
  assert.deepEqual(
    responses.slice(0, -1).map((row) => row.params.event.type),
    ['step', 'tools', 'results', 'step'],
  )
  assert.ok(
    responses.slice(0, -1).every((row) => row.method === 'agent/event' && row.params.id === 1),
  )
  assert.doesNotMatch(JSON.stringify(responses), /private|sensitive/)
  const metadata = await f.serve([
    [
      request(2, 'sessions.fork', { source: 'work', target: 'copy', revision: 1 }),
      request(3, 'sessions.list'),
      request(4, 'sessions.history', { name: 'copy' }),
      request(5, 'tools.list'),
    ]
      .map(frame)
      .join(''),
  ])
  assert.deepEqual(
    metadata.map((row) => row.result),
    [
      { ok: true },
      [
        { name: 'copy', turns: 1 },
        { name: 'work', turns: 1 },
      ],
      [{ prompt: '请求', answer: '完成' }],
      ['read'],
    ],
  )
})

test('bad JSON, bad UTF-8, invalid parameters and oversized lines do not poison later requests', async () => {
  await using f = await fixture({
    async complete() {
      throw new Error('sensitive detail')
    },
  })
  const output = await f.serve([
    '{\n',
    Buffer.from([0xff, 10]),
    'x'.repeat(1024 * 1024),
    'overflow\n',
    'null\n',
    frame(request(1, 'not-found')),
    frame(request(2, 'run', { prompt: ' ' })),
    frame(request(undefined, 'tools.list')),
    frame(request(3, 'run', { prompt: 'test' })),
    frame(request(4, 'sessions.fork', { source: 'missing', target: 'branch' })),
    JSON.stringify(request(5, 'tools.list')),
  ])
  assert.doesNotMatch(JSON.stringify(output), /sensitive/)
  const errors = output
    .filter((r) => r.error)
    .map((r) => r.error.code)
    .sort()
  assert.deepEqual(errors, [-32700, -32700, -32600, -32600, -32601, -32602, -32000, -32603].sort())
  assert.deepEqual(
    output.filter((r) => r.result).map((r) => r.result),
    [['read']],
  )
})

test('mixed batches suppress notification replies, reject overlapping runs and support targeted cancellation', async () => {
  let attempts = 0
  await using f = await fixture({
    async complete({ signal }) {
      attempts++
      return new Promise((_, reject) =>
        signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
      )
    },
  })
  const output = await f.serve([
    frame([
      request(1, 'run', { prompt: 'block', session: 'demo' }),
      request(2, 'run', { prompt: 'busy' }),
      request(3, 'cancel', { id: 2 }),
      request(4, 'cancel', { id: 1 }),
      request(undefined, 'unknown'),
    ]),
  ])
  const batch = output.find(Array.isArray)
  assert.deepEqual(
    batch?.map((row) => row.error?.code ?? row.result),
    [-32800, -32001, { cancelled: false }, { cancelled: true }],
  )
  // Same-batch cancellation is observed before dispatch to the provider.
  assert.equal(attempts, 0)
  assert.deepEqual(f.app.sessions.list(), [])
})

test('run timeout yields an error and releases its session and progress listener', async () => {
  let attempts = 0
  await using f = await fixture({
    async complete({ signal }) {
      if (attempts++) return { content: 'ok', calls: [] }
      return new Promise((_, reject) =>
        signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
      )
    },
  })
  const attemptsOf = () =>
    f.serve([frame(request(1, 'run', { prompt: 'timed', session: 'same', timeoutMs: 25 }))])
  assert.equal((await attemptsOf()).at(-1)?.error.code, -32002)
  const output = await attemptsOf()
  assert.equal(output.at(-1)?.result.answer, 'ok')
  assert.equal(output.filter((row) => row.method === 'agent/event').length, 1)
  assert.equal(f.app.sessions.history('same').length, 1)
})

test('host abort closes idle input and signals a running agent without sending private error details', async () => {
  const started = Promise.withResolvers<void>()
  let aborted = false
  await using f = await fixture({
    async complete({ signal }) {
      started.resolve()
      return new Promise((_, reject) =>
        signal.addEventListener(
          'abort',
          () => {
            aborted = true
            reject(new Error('private failure'))
          },
          { once: true },
        ),
      )
    },
  })
  const controller = new AbortController()
  const input = new PassThrough()
  const output = new PassThrough()
  const serving = serveRpc(f.app, input, output, controller.signal)
  input.write(frame(request(1, 'run', { prompt: 'waiting' })))
  await started.promise
  controller.abort()
  await serving
  assert.ok(aborted)
  assert.ok(input.destroyed)
  assert.doesNotMatch(String(output.read()), /private/)
})

test('configured provider keys are masked in final answers and stored history responses', async (t) => {
  const original = process.env.AICODE_API_KEY
  const secret = 'test-rpc-credential'
  process.env.AICODE_API_KEY = secret
  t.after(() => {
    if (original === undefined) delete process.env.AICODE_API_KEY
    else process.env.AICODE_API_KEY = original
  })
  await using f = await fixture({
    async complete() {
      return { content: secret, calls: [] }
    },
  })
  const run = await f.serve([frame(request(1, 'run', { prompt: secret, session: 'work' }))])
  const history = await f.serve([frame(request(2, 'sessions.history', { name: 'work' }))])
  assert.equal(run.at(-1)?.result.answer, '[redacted]')
  assert.deepEqual(history[0].result, [{ prompt: '[redacted]', answer: '[redacted]' }])
})

test('a separate cancel notification can interrupt a blocked request on the same open pipe', async () => {
  await using f = await fixture({
    async complete({ signal }) {
      return new Promise((_, reject) =>
        signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
      )
    },
  })
  const input = new PassThrough()
  const output = new PassThrough()
  const lines: string[] = []
  output.on('data', (chunk) => {
    const line = chunk.toString().trim()
    lines.push(line)
    const reply = JSON.parse(line)
    if (reply.method === 'agent/event') input.write(frame(request(undefined, 'cancel', { id: 8 })))
    else input.end()
  })
  const serving = serveRpc(f.app, input, output, AbortSignal.timeout(3000))
  input.write(frame(request(8, 'run', { prompt: 'wait', timeoutMs: 1000 })))
  await serving
  assert.equal(lines.length, 2)
  assert.equal(JSON.parse(lines[1] ?? '{}').error.code, -32800)
})

test('overlapping provider credentials stay masked during rotation even at the short key boundary', async () => {
  const { redactor } = await import('../src/plugins/rpc.ts')
  const older = 'fixture-key'
  const active = new Set<string>()
  const { mask, chunk } = redactor({ DEEPSEEK_API_KEY: older }, active)
  active.add(older + '-longer')
  assert.equal(mask(older + '-longer'), '[redacted]')
  assert.equal(
    chunk('a ' + older) + chunk('-longer') + chunk(' b ' + older) + chunk(),
    'a [redacted] b [redacted]',
  )
})
