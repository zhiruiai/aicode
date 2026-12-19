import assert from 'node:assert/strict'
import test from 'node:test'
import type { ModelRequest } from '../src/contracts.ts'
import { chatModel } from '../src/plugins/model/index.ts'

const config = { baseURL: 'https://api.deepseek.com/', model: 'deepseek-flash' }
const request: ModelRequest = {
  messages: [{ role: 'user', content: 'Read a and b' }],
  tools: [{ name: 'read', description: 'Read file', parameters: { type: 'object' } }],
  signal: new AbortController().signal,
  maxTokens: 512,
  onText: () => {},
}

function events(...frames: unknown[]) {
  const data = frames.map((value) => 'data: ' + JSON.stringify(value)).join('\r\n\r\n')
  const bytes = Buffer.from(`: keep-alive\r\n\r\n${data}\r\n\r\ndata: [DONE]\r\n\r\n`)
  return new Response(
    new ReadableStream({
      start(controller) {
        for (const byte of bytes) controller.enqueue(Uint8Array.of(byte))
        controller.close()
      },
    }),
    { headers: { 'content-type': 'text/event-stream; charset=utf-8' } },
  )
}

function choice(delta: object, finish_reason: string | null = null) {
  return { choices: [{ delta, finish_reason }] }
}

test('assembles interleaved tool calls across arbitrary UTF-8 chunks and reports usage', async () => {
  const visible: string[] = []
  const model = chatModel({
    ...config,
    fetch: async () =>
      events(
        choice({ reasoning_content: 'opaque' }),
        choice({ content: '开始' }),
        choice({
          tool_calls: [
            { index: 0, id: 'a', function: { name: 're', arguments: '{"path":"' } },
            { index: 1, id: 'b', function: { name: 'read', arguments: '{"path":"' } },
          ],
        }),
        choice({
          tool_calls: [
            { index: 1, function: { arguments: 'b"}' } },
            { index: 0, function: { name: 'ad', arguments: 'a"}' } },
          ],
        }),
        {
          ...choice({}, 'tool_calls'),
          usage: { prompt_tokens: 12, completion_tokens: 8, prompt_cache_hit_tokens: 4 },
        },
      ),
  })
  const response = await model.complete({ ...request, onText: (s) => visible.push(s) })
  assert.deepEqual(visible, ['开始'])
  assert.deepEqual(response, {
    content: '开始',
    reasoning: 'opaque',
    calls: [
      { id: 'a', name: 'read', arguments: '{"path":"a"}' },
      { id: 'b', name: 'read', arguments: '{"path":"b"}' },
    ],
    usage: { input: 12, output: 8, cached: 4 },
  })
})

test('replays DeepSeek tool history, keeps adapter fields private and accepts JSON replies', async () => {
  const model = chatModel({
    ...config,
    apiKey: 'test-token',
    fetch: async (input, init) => {
      const req = new Request(input, init)
      assert.equal(req.url, 'https://api.deepseek.com/chat/completions')
      assert.equal(req.headers.get('authorization'), 'Bearer test-token')
      assert.deepEqual(await req.json(), {
        model: 'deepseek-flash',
        max_tokens: 512,
        stream: true,
        stream_options: { include_usage: true },
        tools: [{ type: 'function', function: request.tools[0] }],
        messages: [
          ...request.messages,
          {
            role: 'assistant',
            content: '',
            reasoning_content: 'opaque',
            tool_calls: [
              { id: 'a', type: 'function', function: { name: 'read', arguments: '{}' } },
            ],
          },
          { role: 'tool', tool_call_id: 'a', content: 'ok' },
        ],
      })
      return Response.json({ choices: [{ message: { content: 'done' }, finish_reason: 'stop' }] })
    },
  })
  const visible: string[] = []
  const result = await model.complete({
    ...request,
    messages: [
      ...request.messages,
      {
        role: 'assistant',
        content: '',
        reasoning: 'opaque',
        calls: [{ id: 'a', name: 'read', arguments: '{}' }],
      },
      { role: 'tool', id: 'a', content: 'ok' },
    ],
    onText: (chunk) => visible.push(chunk),
  })
  assert.deepEqual(result, { content: 'done', calls: [] })
  assert.deepEqual(visible, ['done'])
})

test('direct OpenAI requests use completion limits and read a separate usage frame', async () => {
  const model = chatModel({
    baseURL: 'https://api.openai.com/v1',
    model: 'test',
    fetch: async (input, init) => {
      const req = new Request(input, init)
      assert.equal(req.url, 'https://api.openai.com/v1/chat/completions')
      assert.equal(req.headers.has('authorization'), false)
      assert.deepEqual(await req.json(), {
        model: 'test',
        stream: true,
        stream_options: { include_usage: true },
        max_completion_tokens: 512,
        messages: [{ role: 'assistant', content: 'hello' }],
      })
      return events(choice({ content: 'done' }, 'stop'), {
        choices: [],
        usage: {
          prompt_tokens: 42,
          completion_tokens: 3,
          prompt_tokens_details: { cached_tokens: 30 },
        },
      })
    },
  })
  const result = await model.complete({
    ...request,
    tools: [],
    messages: [{ role: 'assistant', content: 'hello', calls: [], reasoning: 'opaque' }],
  })
  assert.deepEqual(result.usage, { input: 42, output: 3, cached: 30 })
})

test('retries transient HTTP errors and stops at a rejected request without exposing response bodies', async () => {
  let attempts = 0
  const model = chatModel({
    ...config,
    fetch: async () =>
      new Response('private', {
        status: [429, 503, 401][attempts++],
        headers: { 'retry-after': '0' },
      }),
  })
  await assert.rejects(model.complete(request), /^Error: Model HTTP 401$/)
  assert.equal(attempts, 3)
})

test('cancels retry delays immediately', { timeout: 2000 }, async () => {
  const controller = new AbortController()
  let attempts = 0
  const model = chatModel({
    ...config,
    fetch: async () => {
      attempts++
      setImmediate(() => controller.abort())
      return new Response(null, { status: 429, headers: { 'retry-after': '20' } })
    },
  })
  await assert.rejects(model.complete({ ...request, signal: controller.signal }), {
    name: 'AbortError',
  })
  assert.equal(attempts, 1)
})

test('never retries an interrupted stream after visible text', async () => {
  let attempts = 0
  const model = chatModel({
    ...config,
    fetch: async () => {
      attempts++
      return new Response(`data: ${JSON.stringify(choice({ content: 'partial' }))}\n\n`, {
        headers: { 'content-type': 'text/event-stream' },
      })
    },
  })
  const visible: string[] = []
  await assert.rejects(
    model.complete({ ...request, onText: (t) => visible.push(t) }),
    /Interrupted/,
  )
  assert.equal(attempts, 1)
  assert.deepEqual(visible, ['partial'])
})

test('rejects incomplete tool turns even if they contain syntactically valid arguments', async () => {
  const call = { id: 'id', function: { name: 'edit', arguments: '{}' } }
  const run = (...frames: unknown[]) =>
    chatModel({
      ...config,
      fetch: async () => events(...frames),
    }).complete(request)
  await assert.rejects(run(choice({ tool_calls: [call] }, 'length')), /length/)
  await assert.rejects(run(choice({ tool_calls: [call] })), /finish/)
  await assert.rejects(run(choice({ content: 'done' }, 'tool_calls')), /tool/)
  await assert.rejects(run(choice({ tool_calls: [{ ...call, index: 1 }] }, 'tool_calls')), /tool/i)
  await assert.rejects(run(choice({}, 'stop'), choice({ tool_calls: [call] })), /finish/)
})

test('cancelling a stream suppresses already buffered deltas', async () => {
  const controller = new AbortController()
  const visible: string[] = []
  const model = chatModel({
    ...config,
    fetch: async () => events(choice({ content: 'first' }), choice({ content: 'second' }, 'stop')),
  })
  await assert.rejects(
    model.complete({
      ...request,
      signal: controller.signal,
      onText: (t) => {
        visible.push(t)
        controller.abort()
      },
    }),
    { name: 'AbortError' },
  )
  assert.deepEqual(visible, ['first'])
})
