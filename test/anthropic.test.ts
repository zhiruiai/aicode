import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { text } from 'node:stream/consumers'
import test from 'node:test'
import { IncompleteResponse, type ModelRequest } from '../src/contracts.ts'
import { anthropicModel } from '../src/plugins/model/index.ts'

const request: ModelRequest = {
  messages: [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'inspect' },
  ],
  tools: [{ name: 'read', description: 'read file', parameters: { type: 'object' } }],
  signal: new AbortController().signal,
  maxTokens: 2048,
  onText: () => {},
}
const version = '2026-10-21'
const config = { model: 'test', apiKey: 'private' }
const usage = {
  input_tokens: 10,
  cache_creation_input_tokens: 4,
  cache_read_input_tokens: 8,
  output_tokens: 1,
}
const start = { type: 'message_start', message: { content: [], usage } }
const delta = (stop_reason: string) => ({
  type: 'message_delta',
  delta: { stop_reason },
  usage: { output_tokens: 23 },
})
const stop = { type: 'message_stop' }
const tool = { type: 'tool_use', id: 'r1', name: 'read', input: {} }
function block(index: number, content_block: object, ...parts: object[]) {
  return [
    { type: 'content_block_start', index, content_block },
    ...parts.map((delta) => ({ type: 'content_block_delta', index, delta })),
    { type: 'content_block_stop', index },
  ]
}
function stream(...events: { type: string }[]) {
  const bytes = Buffer.from(
    events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''),
  )
  return new Response(
    new ReadableStream({
      start(controller) {
        for (let i = 0; i < bytes.length; i += 7) controller.enqueue(bytes.subarray(i, i + 7))
        controller.close()
      },
    }),
    { headers: { 'content-type': 'text/event-stream' } },
  )
}

test('Messages preserves signed blocks and groups tool results without streaming provider metadata', async () => {
  const seen: string[] = []
  const requests: unknown[] = []
  const adapter = anthropicModel({
    ...config,
    fetch: async (input, init) => {
      const req = new Request(input, init)
      assert.equal(req.url, 'https://api.anthropic.com/v1/messages')
      assert.equal(req.headers.get('anthropic-version'), version)
      assert.equal(req.headers.get('x-api-key'), 'private')
      assert.equal(req.headers.has('authorization'), false)
      assert.equal(req.redirect, 'error')
      requests.push(await req.json())
      if (requests.length === 1)
        return stream(
          start,
          { type: 'ping' },
          ...block(
            0,
            { type: 'thinking', thinking: '', signature: '' },
            { type: 'signature_delta', signature: 'opaque' },
          ),
          ...block(1, { type: 'text', text: '' }, { type: 'text_delta', text: '检查' }),
          ...block(
            2,
            tool,
            { type: 'input_json_delta', partial_json: '{"path":' },
            { type: 'input_json_delta', partial_json: '"a"}' },
          ),
          ...block(3, { ...tool, id: 'r2' }),
          delta('tool_use'),
          stop,
        )
      return Response.json({
        type: 'message',
        content: [{ type: 'text', text: 'done' }],
        stop_reason: 'end_turn',
        usage,
      })
    },
  })
  const onText = (s: string) => seen.push(s)
  const { usage: cost, ...reply } = await adapter.complete({ ...request, onText })
  assert.deepEqual(cost, { input: 22, output: 23, cached: 8 })
  assert.deepEqual(reply.calls, [
    { id: 'r1', name: 'read', arguments: '{"path":"a"}' },
    { id: 'r2', name: 'read', arguments: '{}' },
  ])
  const answer = await adapter.complete({
    ...request,
    onText,
    messages: [
      ...request.messages,
      { role: 'assistant', ...reply },
      { role: 'tool', id: 'r1', content: 'one' },
      { role: 'tool', id: 'r2', content: 'Error: denied' },
    ],
  })
  assert.deepEqual(answer, {
    content: 'done',
    calls: [],
    usage: { input: 22, output: 1, cached: 8 },
  })
  assert.deepEqual(seen, ['检查', 'done'])
  assert.deepEqual(requests[1], {
    model: 'test',
    max_tokens: 2048,
    stream: true,
    system: 'sys',
    tools: [{ name: 'read', description: 'read file', input_schema: { type: 'object' } }],
    messages: [
      { role: 'user', content: 'inspect' },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: '', signature: 'opaque' },
          { type: 'text', text: '检查' },
          { ...tool, input: { path: 'a' } },
          { ...tool, id: 'r2' },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'r1', content: 'one' },
          { type: 'tool_result', tool_use_id: 'r2', content: 'Error: denied', is_error: true },
        ],
      },
    ],
  })
})

test('Messages rejects truncated, malformed and mismatched tool turns before dispatch', async () => {
  const run = (...events: { type: string }[]) =>
    anthropicModel({ ...config, fetch: async () => stream(start, ...events) }).complete(request)
  await assert.rejects(run(...block(0, tool), delta('tool_use')), /Interrupted/)
  await assert.rejects(run(...block(0, tool), delta('end_turn'), stop), /tool/i)
  await assert.rejects(
    run(
      ...block(0, tool, { type: 'input_json_delta', partial_json: '[]' }),
      delta('tool_use'),
      stop,
    ),
    /argument/i,
  )
  await assert.rejects(
    run(...block(0, tool), delta('max_tokens'), stop),
    (err) => err instanceof IncompleteResponse && err.usage?.output === 23,
  )
})

test('Messages retries an overload only before the stream using the same loopback request', async (t) => {
  const bodies: string[] = []
  const server = createServer(async (req, res) => {
    assert.equal(req.url, '/v1/messages')
    bodies.push(await text(req))
    if (bodies.length === 1) res.writeHead(529, { 'retry-after': '0' }).end('private')
    else
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          type: 'message',
          content: [{ type: 'text', text: 'ok' }],
          stop_reason: 'end_turn',
          usage,
        }),
      )
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.close()
    server.closeAllConnections()
  })
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const adapter = anthropicModel({
    ...config,
    baseURL: `http://127.0.0.1:${address.port}`,
    stream: false,
  })
  assert.equal((await adapter.complete({ ...request, tools: [] })).content, 'ok')
  assert.equal(bodies.length, 2)
  assert.equal(bodies[0], bodies[1])
  const body = JSON.parse(bodies[0] ?? '')
  assert.equal(body.stream, false)
  assert.equal(body.tools, undefined)
})

test('Messages cancels a stalled body and hides server error text', async () => {
  const controller = new AbortController()
  const model = anthropicModel({
    ...config,
    fetch: async () =>
      new Response(
        new ReadableStream({
          start() {
            setImmediate(() => controller.abort())
          },
        }),
        { headers: { 'content-type': 'text/event-stream' } },
      ),
  })
  await assert.rejects(model.complete({ ...request, signal: controller.signal }), {
    name: 'AbortError',
  })
  const error = { type: 'error', error: { message: 'private' } }
  const faulty = anthropicModel({ ...config, fetch: async () => stream(start, error) })
  await assert.rejects(faulty.complete(request), /^Error: Model API error$/)
  await assert.rejects(faulty.complete({ ...request, maxTokens: 0 }), /maxTokens/)
})
