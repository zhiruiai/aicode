import assert from 'node:assert/strict'
import test from 'node:test'
import { createHarness, type ImageAttachment } from '../src/index.ts'

const png: ImageAttachment = {
  mimeType: 'image/png',
  data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
}

test('images stay attached to the original user turn only, at a fixed context cost', async (t) => {
  let step = 0
  const costs: number[] = []
  const app = await createHarness({
    model: {
      async complete({ messages }) {
        step++
        const attached = messages.flatMap((m) => ('images' in m ? (m.images ?? []) : []))
        if (step === 1) return { content: 'baseline', calls: [] }
        assert.deepEqual(attached, step <= 3 ? [png] : [])
        if (step === 2)
          return {
            content: '',
            calls: [{ name: 'checkpoint', id: 'p', arguments: '{"note":"ready"}' }],
          }
        return { content: 'inspected', calls: [] }
      },
    },
  })
  t.after(app.fiber.dispose)
  app.on('agent/event', (e) => {
    if (e.type === 'step') costs.push(e.contextTokens)
  })
  await app.agent.run('inspect')
  await app.agent.run('inspect', { session: 'images', images: [png] })
  assert.equal(costs[1]! - costs[0]!, 1600)
  assert.match(app.sessions.export('images')[0]!.prompt, /\[图像 ×1\]/)
  assert.ok(!JSON.stringify(app.sessions.export('images')).includes(png.data))
  await app.agent.run('next', { session: 'images' })
})

test('invalid, mislabeled, excess and oversized images are refused before any request', async (t) => {
  let calls = 0
  const app = await createHarness({
    model: {
      async complete() {
        calls++
        return { content: 'bad', calls: [] }
      },
    },
  })
  t.after(app.fiber.dispose)
  const bytes = Buffer.alloc(2 * 1024 * 1024 + 1)
  bytes.set(Buffer.from(png.data, 'base64'))
  const large = { ...png, data: bytes.toString('base64') }
  const invalid: ImageAttachment[][] = [
    [{ ...png, data: png.data + '!' }],
    [{ ...png, mimeType: 'image/webp' }],
    [png, png, png, png],
    [large, large],
  ]
  for (const images of invalid) await assert.rejects(app.agent.run('inspect', { images }), /image/i)
  assert.equal(calls, 0)
})
