import assert from 'node:assert/strict'
import { mkdtempDisposable, readFile, readdir, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { IncompleteResponse, type Model } from '../src/contracts.ts'
import { acp } from '../src/plugins/acp/index.ts'
import { createHarness, type HarnessOptions } from '../src/preset.ts'

const text = (text: string) => ({ type: 'text', text })

async function client(
  complete: Model['complete'],
  options: Partial<HarnessOptions> = {},
  timeout = 5000,
) {
  const dir = await mkdtempDisposable(join(tmpdir(), 'aicode-acp-'))
  const root = dir.path
  const bridge = acp({ root, permissionTimeoutMs: timeout })
  const ctx = await createHarness({
    root,
    model: { complete },
    learn: false,
    temporarySessions: true,
    ...options,
    approveTool: bridge.approveTool,
  })
  const input = new PassThrough()
  const output = new PassThrough()
  const lines = createInterface({ input: output })
  const replies = lines[Symbol.asyncIterator]()
  const serving = bridge.run(ctx, input, output, AbortSignal.timeout(8000))
  function send(id: number | undefined, method: string, params: object) {
    input.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
  }
  async function next() {
    const { value, done } = await replies.next()
    assert(!done)
    const packet = JSON.parse(value)
    assert.equal(packet.jsonrpc, '2.0')
    return packet
  }
  async function request(method: string, params: object) {
    send(1, method, params)
    const packet = await next()
    assert.equal(packet.id, 1)
    return packet
  }
  return {
    ctx,
    root,
    input,
    output,
    serving,
    send,
    next,
    request,
    async open(initialize = true): Promise<string> {
      if (initialize) {
        const { result } = await request('initialize', {
          protocolVersion: 2,
          clientCapabilities: {},
        })
        assert.equal(result.protocolVersion, 1)
        assert.deepEqual(result.agentCapabilities.sessionCapabilities.close, {})
      }
      const { result } = await request('session/new', { cwd: root, mcpServers: [] })
      return result.sessionId
    },
    prompt(sessionId: string, task = 'work') {
      send(7, 'session/prompt', { sessionId, prompt: [text(task)] })
    },
    choose(id: string, optionId: string) {
      input.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id,
          result: { outcome: { outcome: 'selected', optionId } },
        }) + '\n',
      )
    },
    async [Symbol.asyncDispose]() {
      input.end()
      await serving
      lines.close()
      await ctx.fiber.dispose()
      await dir.remove()
    },
  }
}

test('ACP negotiates v1, recovers malformed frames and enforces a fixed workspace', async () => {
  await using c = await client(async () => assert.fail())
  c.input.write('{\n[]\n' + 'a'.repeat(1024 * 1024 + 1) + '\n')
  for (const code of [-32700, -32600, -32600]) assert.equal((await c.next()).error.code, code)
  assert.equal((await c.request('session/new', { cwd: c.root })).error.code, -32600)
  const sessionId = await c.open()
  for (const config of [
    { cwd: '.' },
    { cwd: tmpdir() },
    { additionalDirectories: [tmpdir()] },
    { systemPrompt: { mode: 'override' } },
    { mcpServers: [{ command: 'untrusted', args: [] }] },
  ])
    assert.equal((await c.request('session/new', { cwd: c.root, ...config })).error.code, -32602)
  assert.equal((await c.request('session/load', { sessionId })).error.code, -32601)
  assert.equal(
    (await c.request('session/prompt', { sessionId, prompt: [{ type: 'image' }] })).error.code,
    -32602,
  )
  for (let i = 0; i < 2; i++)
    assert.deepEqual((await c.request('session/close', { sessionId })).result, {})
  c.prompt(sessionId)
  const error = (await c.next()).error
  assert.equal(error.code, -32002)
  assert.equal(error.data.sessionId, sessionId)
})

test('ACP canonicalizes workspace aliases and recovers when the supplied cwd does not exist', async () => {
  await using c = await client(async () => assert.fail())
  await c.open()
  await using dir = await mkdtempDisposable(join(tmpdir(), 'aicode-acp-alias-'))
  const cwd = join(dir.path, 'alias')
  assert.equal((await c.request('session/new', { cwd })).error.code, -32602)
  await symlink(c.root, cwd, process.platform === 'win32' ? 'junction' : 'dir')
  try {
    assert.equal(typeof (await c.request('session/new', { cwd })).result.sessionId, 'string')
  } finally {
    await unlink(cwd)
  }
})

test('ACP streams text without split credentials, preserves resource references and isolates history', async (t) => {
  const prior = process.env.AICODE_API_KEY
  process.env.AICODE_API_KEY = 'secret-token'
  t.after(() => {
    if (prior === undefined) delete process.env.AICODE_API_KEY
    else process.env.AICODE_API_KEY = prior
  })
  const prompts: string[] = []
  await using c = await client(async ({ messages, onText }) => {
    prompts.push(messages.at(-1)!.content)
    onText('你好 sec')
    onText('ret-token!')
    return { content: '你好 secret-token!', reasoning: 'private reasoning', calls: [] }
  })
  const a = await c.open(),
    b = await c.open(false)
  assert.notEqual(a, b)
  for (const sessionId of [a, a, b]) {
    c.send(7, 'session/prompt', {
      sessionId,
      prompt: [text('see '), { type: 'resource_link', uri: 'file:///x.ts', name: 'x.ts' }],
    })
    const chunks = [await c.next(), await c.next()]
    for (const packet of chunks) {
      assert.equal(packet.method, 'session/update')
      assert.equal(packet.params.sessionId, sessionId)
      assert.equal(packet.params.update.sessionUpdate, 'agent_message_chunk')
    }
    assert.equal(
      chunks.map((packet) => packet.params.update.content.text).join(''),
      '你好 [redacted]!',
    )
    assert.equal((await c.next()).result.stopReason, 'end_turn')
  }
  assert.match(prompts[0]!, /file:\/\/\/x\.ts/)
  assert.match(prompts[1]!, /Earlier exchanges/)
  assert.equal(prompts[2], prompts[0])
})

function singleTool(name: string, args: object): Model['complete'] {
  return async ({ messages }) => {
    const last = messages.at(-1)!
    if (last.role === 'tool')
      return { content: last.content.startsWith('Error:') ? 'refused' : 'done', calls: [] }
    return { content: '', calls: [{ id: 'same-id', name, arguments: JSON.stringify(args) }] }
  }
}

test('ACP reports reads without leaking output, falls back to the final text and cannot grant writes', async () => {
  await using c = await client(singleTool('read', { path: 'input.txt' }))
  await writeFile(join(c.root, 'input.txt'), 'private payload')
  const sessionId = await c.open()
  c.prompt(sessionId)
  const start = (await c.next()).params.update,
    end = (await c.next()).params.update
  assert.equal(start.sessionUpdate, 'tool_call')
  assert.equal(start.kind, 'read')
  assert.equal(end.toolCallId, start.toolCallId)
  assert.equal(end.status, 'completed')
  assert.doesNotMatch(JSON.stringify([start, end]), /private payload/)
  assert.equal((await c.next()).params.update.content.text, 'done')
  assert.equal((await c.next()).result.stopReason, 'end_turn')
  c.ctx.model.complete = singleTool('write', { path: 'out.txt', content: 'no' })
  c.prompt(sessionId)
  assert.equal((await c.next()).params.update.content.text, 'refused')
  assert.equal((await c.next()).result.stopReason, 'end_turn')
  assert.deepEqual(await readdir(c.root), ['input.txt'])
})

test('ACP asks once per action, drops stale responses and never broadens an argv allowlist', async () => {
  const args = { path: 'output.txt', content: 'saved' }
  await using c = await client(singleTool('write', args), { write: true, allow: [] })
  const sessionId = await c.open()
  const ids = new Set<string>()
  let old: string | undefined
  for (const decision of ['reject-once', 'allow-always', 'allow-once', 'allow-once']) {
    const execute = ids.size === 3
    if (execute) c.ctx.model.complete = singleTool('run', { program: 'not-allowed', args: [] })
    c.prompt(sessionId)
    const start = (await c.next()).params.update
    assert.equal(start.status, 'pending')
    assert(!ids.has(start.toolCallId))
    ids.add(start.toolCallId)
    const permission = await c.next()
    assert.equal(permission.method, 'session/request_permission')
    assert.equal(permission.params.toolCall.toolCallId, start.toolCallId)
    assert.deepEqual(
      permission.params.options.map((o: { kind: string }) => o.kind),
      ['allow_once', 'reject_once'],
    )
    if (!execute) assert.deepEqual(permission.params.toolCall.rawInput, args)
    if (old) c.choose(old, 'allow-once')
    c.choose(permission.id, decision)
    old = permission.id
    const approved = decision === 'allow-once'
    if (approved) assert.equal((await c.next()).params.update.status, 'in_progress')
    const ok = approved && !execute
    assert.equal((await c.next()).params.update.status, ok ? 'completed' : 'failed')
    assert.equal((await c.next()).params.update.content.text, ok ? 'done' : 'refused')
    assert.equal((await c.next()).result.stopReason, 'end_turn')
    if (!approved) assert.deepEqual(await readdir(c.root), [])
  }
  assert.equal(await readFile(join(c.root, 'output.txt'), 'utf8'), 'saved')
})

test('ACP cancels a pending permission, expires unanswered approvals and discards late grants', async () => {
  await using c = await client(
    singleTool('write', { path: 'blocked.txt', content: 'blocked' }),
    { write: true },
    100,
  )
  const sessionId = await c.open()
  for (const cancel of [true, false]) {
    c.prompt(sessionId)
    assert.equal((await c.next()).params.update.status, 'pending')
    const permission = await c.next()
    if (cancel) c.send(undefined, 'session/cancel', { sessionId })
    const expired = await c.next()
    assert.equal(expired.method, '$/cancel_request')
    assert.equal(expired.params.requestId, permission.id)
    c.choose(permission.id, 'allow-once')
    if (!cancel) {
      assert.equal((await c.next()).params.update.status, 'failed')
      assert.equal((await c.next()).params.update.content.text, 'refused')
    }
    const response = await c.next()
    assert.equal(response.id, 7)
    assert.equal(response.result.stopReason, cancel ? 'cancelled' : 'end_turn')
  }
  assert.deepEqual(await readdir(c.root), [])
  assert.equal(c.ctx.sessions.history(sessionId).length, 1)
})

test('ACP blocks concurrent prompts, supports request cancellation, and aborts the model on EOF', async () => {
  let entered = Promise.withResolvers<AbortSignal>()
  await using c = await client(async ({ signal }) => {
    entered.resolve(signal)
    return new Promise((_, reject) =>
      signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
    )
  })
  const sessionId = await c.open()
  c.prompt(sessionId)
  const first = await entered.promise
  c.send(undefined, 'session/cancel', { sessionId: 'unrelated' })
  const busy = await c.request('session/prompt', { sessionId, prompt: [text('overlap')] })
  assert.equal(busy.error.code, -32600)
  assert(!first.aborted)
  c.send(undefined, '$/cancel_request', { requestId: 7 })
  assert.equal((await c.next()).result.stopReason, 'cancelled')
  entered = Promise.withResolvers<AbortSignal>()
  c.prompt(sessionId)
  const second = await entered.promise
  c.input.end()
  await c.serving
  assert(second.aborted)
  assert.deepEqual(c.ctx.sessions.history(sessionId), [])
  assert.equal(c.output.listenerCount('close'), 0)
})

test('ACP maps model limits and timeout without including private errors', async () => {
  const errors = [
    new IncompleteResponse('length'),
    new DOMException('private', 'TimeoutError'),
    new Error('private'),
  ]
  await using c = await client(async () => {
    throw errors.shift()
  })
  const sessionId = await c.open()
  c.prompt(sessionId)
  assert.equal((await c.next()).result.stopReason, 'max_tokens')
  for (const code of [-32800, -32603]) {
    c.prompt(sessionId)
    const response = await c.next()
    assert.equal(response.error.code, code)
    assert.doesNotMatch(JSON.stringify(response), /private/)
  }
})

test('ACP explains blocked project checks without forwarding source or command output', async () => {
  for (const checkCode of [true, false]) {
    const verify = checkCode
      ? undefined
      : [process.execPath, '-e', "console.error('private command output');process.exit(1)"]
    await using c = await client(
      singleTool('write', {
        path: 'private.ts',
        content: 'export const privateName:number = "private"',
      }),
      { write: true, checkCode, verify },
    )
    const sessionId = await c.open()
    c.prompt(sessionId)
    assert.equal((await c.next()).params.update.status, 'pending')
    const permission = await c.next()
    c.choose(permission.id, 'allow-once')
    assert.equal((await c.next()).params.update.status, 'in_progress')
    assert.equal((await c.next()).params.update.status, 'completed')
    const { error } = await c.next()
    assert.equal(error.code, -32603)
    assert.match(
      error.message,
      checkCode ? /TypeScript checks failed.*TS2322/ : /Project verification failed/,
    )
    assert.doesNotMatch(error.message, /private|output|\.ts/i)
    assert.deepEqual(c.ctx.sessions.history(sessionId), [])
  }
})
