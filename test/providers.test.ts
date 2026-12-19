import assert from 'node:assert/strict'
import test from 'node:test'
import { modelInfo, modelFromEnv, chatModel } from '../src/plugins/model/index.ts'
import { IncompleteResponse } from '../src/contracts.ts'

const request = {
  messages: [{ role: 'user', content: 'hi' }] as const,
  tools: [],
  signal: new AbortController().signal,
  maxTokens: 10,
  onText: () => {},
}

test('modelInfo is offline, never returns a key, and selects exactly one provider', () => {
  const deepseek = { DEEPSEEK_API_KEY: 'private' }
  const anthropic = { ANTHROPIC_API_KEY: 'private' }
  assert.deepEqual(modelInfo(deepseek), { provider: 'deepseek', model: 'deepseek-flash' })
  assert.deepEqual(modelInfo(anthropic), { provider: 'anthropic', model: 'claude-sonnet-5-5' })
  const both = { ...deepseek, ...anthropic }
  const selected = { ...both, AICODE_PROVIDER: 'anthropic', AICODE_MODEL: 'my-model' }
  assert.deepEqual(modelInfo(selected), { provider: 'anthropic', model: 'my-model' })
  for (const resolve of [modelFromEnv, modelInfo]) {
    assert.throws(() => resolve(both), /AICODE_PROVIDER/)
    assert.throws(() => resolve({ ...deepseek, AICODE_PROVIDER: 'anthropic' }), /ANTHROPIC_API_KEY/)
    assert.throws(
      () => resolve({ AICODE_MODEL: 'name', AICODE_BASE_URL: 'https://user:private@example.org' }),
      /base URL/,
    )
    assert.throws(
      () =>
        resolve({
          AICODE_MODEL: 'name',
          AICODE_BASE_URL: 'http://example.org',
          AICODE_API_KEY: 'key',
        }),
      /HTTPS/,
    )
    assert.throws(
      () => resolve({ ANTHROPIC_API_KEY: 'value\r\nsecret' }),
      (error) => error instanceof Error && !error.message.includes('secret'),
    )
  }
})

test('Chat Completions waits for terminal usage before reporting length and fails closed on malformed stops', async () => {
  const run = (reason: string | null, tool = false) =>
    chatModel({
      baseURL: 'https://api.openai.com/v1',
      model: 'test',
      fetch: async () => {
        const delta = tool
          ? { tool_calls: [{ id: 'a', function: { name: 'read', arguments: '{}' } }] }
          : { content: 'foo' }
        const frames = [
          { choices: [{ delta, finish_reason: reason }] },
          { choices: [], usage: { prompt_tokens: 20, completion_tokens: 10 } },
        ]
        return new Response(
          frames.map((f) => 'data: ' + JSON.stringify(f) + '\n\n').join('') + 'data: [DONE]\n\n',
          { headers: { 'content-type': 'text/event-stream' } },
        )
      },
    }).complete(request)
  await assert.rejects(
    run('length'),
    (err) =>
      err instanceof IncompleteResponse && err.usage?.input === 20 && err.usage.output === 10,
  )
  await assert.rejects(run('stop', true), /tool/i)
  await assert.rejects(
    run('private'),
    (err) => err instanceof Error && !err.message.includes('private'),
  )
  await assert.rejects(run(null), /finish/)
})

test('DeepSeek replays an explicitly empty reasoning field on tool rounds', async () => {
  const model = chatModel({
    baseURL: 'https://api.deepseek.com',
    model: 'deepseek-flash',
    fetch: async () =>
      Response.json({
        choices: [
          {
            message: {
              reasoning_content: '',
              tool_calls: [{ id: 't', function: { name: 'read', arguments: '{}' } }],
            },
            finish_reason: 'tool_calls',
          },
        ],
      }),
  })
  assert.equal((await model.complete(request)).reasoning, '')
})
