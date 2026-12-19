import assert from 'node:assert/strict'
import test from 'node:test'
import { modelFromEnv } from '../src/plugins/model/index.ts'

test('only user attachments become inline images, keeping plain messages and original image order', async () => {
  const images = [
    { mimeType: 'image/png', data: 'iVBORw0KGgo=' },
    { mimeType: 'image/jpeg', data: '/9j/' },
  ] as const
  for (const messages of [false, true]) {
    const model = modelFromEnv(
      messages ? { ANTHROPIC_API_KEY: 'fixture' } : { DEEPSEEK_API_KEY: 'fixture' },
      async (_url, init) => {
        const body = JSON.parse(String(init?.body))
        const expected = images.map(({ mimeType, data }) =>
          messages
            ? { type: 'image', source: { type: 'base64', media_type: mimeType, data } }
            : { type: 'image_url', image_url: { url: 'data:' + mimeType + ';base64,' + data } },
        )
        const turns = body.messages
        if (messages) assert.equal(body.system, 'policy')
        else assert.deepEqual(turns.shift(), { role: 'system', content: 'policy' })
        assert.deepEqual(turns, [
          { role: 'user', content: 'plain' },
          { role: 'user', content: [{ type: 'text', text: 'describe' }, ...expected] },
          { role: 'user', content: expected },
        ])
        return Response.json(
          messages
            ? { content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' }
            : { choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] },
        )
      },
    )
    await model.complete({
      messages: [
        { role: 'system', content: 'policy', images },
        { role: 'user', content: 'plain', images: [] },
        { role: 'user', content: 'describe', images },
        { role: 'user', content: '', images },
      ],
      tools: [],
      signal: new AbortController().signal,
      maxTokens: 100,
      onText() {},
    })
  }
})
