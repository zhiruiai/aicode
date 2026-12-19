import assert from 'node:assert/strict'
import test from 'node:test'
import { createHarness, RunMeter, type ModelResponse } from '../src/index.ts'

test('a final answer above budget fails without saving it or double charging the meter', async (t) => {
  const usage = { input: 1950, output: 51, cached: 100 }
  const app = await createHarness({
    budget: 2000,
    model: {
      async complete() {
        return { content: 'answer', calls: [], usage }
      },
    },
  })
  t.after(app.fiber.dispose)
  const finished: boolean[] = []
  app.on('agent/finish', (_, ok) => {
    finished.push(ok)
  })
  const meter = new RunMeter(2000, 3)
  await assert.rejects(app.agent.run('over', { session: 'test', parentMeter: meter }), /budget/)
  assert.deepEqual(meter.usage, usage)
  assert.equal(meter.estimated, false)
  assert.equal(meter.remaining, -1)
  assert.deepEqual(app.sessions.history('test'), [])
  usage.output--
  const exact = await app.agent.run('exact', { session: 'test' })
  assert.deepEqual(exact.usage, usage)
  assert.deepEqual(app.sessions.history('test'), [{ prompt: 'exact', answer: 'answer' }])
  assert.deepEqual(finished, [false, true])
})

test('neither estimated overruns nor an exhausted budget permit further tools', async (t) => {
  let reply: ModelResponse = { content: 'x'.repeat(8000), calls: [] }
  const app = await createHarness({
    budget: 2000,
    model: {
      async complete() {
        return reply
      },
    },
  })
  t.after(app.fiber.dispose)
  let starts = 0
  app.on('tool/start', () => {
    starts++
  })
  await assert.rejects(app.agent.run('over'), /budget/)
  reply = {
    content: '',
    calls: [{ name: 'list', id: 'l', arguments: '{}' }],
    usage: { input: 1999, output: 1, cached: 0 },
  }
  await assert.rejects(app.agent.run('exact'), /budget/)
  assert.equal(starts, 0)
})
