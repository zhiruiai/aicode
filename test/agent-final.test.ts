import assert from 'node:assert/strict'
import test from 'node:test'
import { anthropicModel, chatModel, createHarness, RunMeter } from '../src/index.ts'

const done = { content: 'done', calls: [] }
const call = { name: 'list', id: 'p', arguments: '{"path":"package.json","limit":1}' }
const answer = /final answer only/i

test('a one-step task needs no tool schema space and still streams the final answer', async (t) => {
  const chunks: string[] = []
  const app = await createHarness({
    steps: 1,
    write: true,
    budget: 360,
    contextTokens: 350,
    model: {
      async complete({ finalAnswerOnly, tools, messages, maxTokens, onText }) {
        assert.equal(finalAnswerOnly, true)
        assert.deepEqual(tools, [])
        assert.match(messages[0]!.content, answer)
        assert(maxTokens > 0 && maxTokens < 360)
        onText('do')
        onText('ne')
        return done
      },
    },
  })
  t.after(app.fiber.dispose)
  app.on('agent/event', (event) => {
    if (event.type === 'text') chunks.push(event.text)
  })
  const result = await app.agent.run('explain')
  assert.equal(result.steps, 1)
  assert.deepEqual(chunks, ['do', 'ne'])
  assert(result.estimated && result.usage.input + result.usage.output <= 360)
})

test('the parent step limit wins, keeping visible tool history and steering in order', async (t) => {
  // The final request only fits once unused definitions are removed from the estimate.
  const meter = new RunMeter(2100, 2)
  let requests = 0
  const app = await createHarness({
    steps: 6,
    write: true,
    model: {
      async complete({ finalAnswerOnly, tools, messages }) {
        if (++requests === 1) {
          assert(!finalAnswerOnly)
          assert(tools.some((tool) => tool.name === 'write'))
          return {
            content: '',
            calls: [call],
            reasoning: 'opaque',
            usage: { input: 1450, output: 50, cached: 0 },
          }
        }
        assert.equal(finalAnswerOnly, true)
        assert.match(messages[0]!.content, answer)
        assert.deepEqual(
          messages.slice(-3).map((m) => m.role),
          ['assistant', 'tool', 'user'],
        )
        assert.equal(messages.at(-1)?.content, 'use Chinese')
        const proposal = messages.at(-3)
        assert(proposal?.role === 'assistant')
        assert.equal(proposal.reasoning, 'opaque')
        assert.deepEqual(
          tools.map((tool) => tool.name),
          ['list'],
        )
        return done
      },
    },
  })
  t.after(app.fiber.dispose)
  const updates = ['use Chinese']
  const result = await app.agent.run('inspect', {
    parentMeter: meter,
    steer: () => updates.shift(),
  })
  assert.equal(result.steps, 2)
  assert.equal(requests, 2)
  assert.equal(meter.stepsLeft, 0)
})

test('a checkpoint does not leave tool schemas behind on the final request', async (t) => {
  let n = 0
  const app = await createHarness({
    steps: 2,
    model: {
      async complete({ messages, tools, finalAnswerOnly }) {
        if (!n++)
          return {
            content: '',
            calls: [{ id: 'c', name: 'checkpoint', arguments: '{"note":"progress"}' }],
          }
        assert.equal(finalAnswerOnly, true)
        assert.deepEqual(tools, [])
        assert.match(messages[0]!.content, answer)
        assert.match(messages[1]!.content, /progress/)
        return done
      },
    },
  })
  t.after(app.fiber.dispose)
  await app.agent.run('finish')
})

test('unexpected final calls cannot mutate or commit a turn and are charged only once', async (t) => {
  const meter = new RunMeter(5000, 1)
  let calls = 0
  const usage = { input: 100, output: 20, cached: 0 }
  const app = await createHarness({
    write: true,
    model: {
      async complete() {
        return { content: 'done', usage, calls: [{ id: 'x', name: 'write', arguments: '{}' }] }
      },
    },
  })
  t.after(app.fiber.dispose)
  app.on('tool/start', () => {
    calls++
  })
  await assert.rejects(app.agent.run('write', { parentMeter: meter, session: 's' }), /Step limit/)
  assert.equal(calls, 0)
  assert.equal(meter.steps, 1)
  assert.deepEqual(meter.usage, usage)
  assert.equal(app.sessions.revision('s'), 0)
})

test('an unresolved check fails before spending the last request on a blocked answer', async (t) => {
  let requests = 0
  const app = await createHarness({
    steps: 2,
    model: {
      async complete() {
        requests++
        return requests === 1 ? { content: '', calls: [call] } : done
      },
    },
  })
  t.after(app.fiber.dispose)
  app.on('agent/block', () => (requests ? 'still failing' : undefined))
  await assert.rejects(app.agent.run('fix', { session: 's' }), /still failing/)
  assert.equal(requests, 1)
  assert.equal(app.sessions.revision('s'), 0)
})

test('a project check invalidated during the final reply must settle before committing history', async (t) => {
  const app = await createHarness({
    model: {
      async complete() {
        return done
      },
    },
  })
  t.after(app.fiber.dispose)
  let failure: string | undefined
  app.on('agent/block', () => failure)
  app.on('agent/finalize', async () => {
    await Promise.resolve()
    failure = 'project changed'
  })
  await assert.rejects(app.agent.run('check', { session: 's' }), /project changed/)
  assert.equal(app.sessions.revision('s'), 0)
})

test('a denied tool remains replayable without defining or authorizing it', async (t) => {
  let n = 0
  const model = chatModel({
    baseURL: 'https://api.deepseek.com',
    model: 'fixture',
    stream: false,
    async fetch(_, init) {
      if (!n++)
        return Response.json({
          choices: [
            {
              message: {
                reasoning_content: 'opaque',
                tool_calls: [{ id: 'denied', function: { name: 'write', arguments: '{}' } }],
              },
              finish_reason: 'tool_calls',
            },
          ],
        })
      const body = JSON.parse(String(init?.body))
      assert.equal(body.tools, undefined)
      assert.equal(body.tool_choice, undefined)
      assert.equal(body.messages.at(-2).reasoning_content, 'opaque')
      assert.match(body.messages.at(-1).content, /denied/)
      return Response.json({
        choices: [{ message: { content: 'could not write' }, finish_reason: 'stop' }],
      })
    },
  })
  const app = await createHarness({ model, steps: 2 })
  t.after(app.fiber.dispose)
  assert.equal((await app.agent.run('change')).answer, 'could not write')
  assert.equal(n, 2)
})

test('official endpoints disable tool choice and compatible endpoints drop final schemas while retaining replay', async () => {
  for (const host of [
    'api.openai.com',
    'api.deepseek.com',
    'api.anthropic.com',
    'custom.invalid',
  ]) {
    const anthropic = host === 'api.anthropic.com'
    let n = 0
    const model = (anthropic ? anthropicModel : chatModel)({
      baseURL: 'https://' + host,
      model: 'fixture',
      stream: false,
      async fetch(_, init) {
        const body = JSON.parse(String(init?.body))
        if (!n++) {
          assert.equal(body.tool_choice, undefined)
          return Response.json(
            anthropic
              ? {
                  content: [
                    { type: 'thinking', thinking: 'opaque', signature: 'proof' },
                    { type: 'tool_use', id: 'p', name: 'list', input: { limit: 1 } },
                  ],
                  stop_reason: 'tool_use',
                }
              : {
                  choices: [
                    {
                      message: {
                        reasoning_content: 'opaque',
                        tool_calls: [{ id: call.id, function: call }],
                      },
                      finish_reason: 'tool_calls',
                    },
                  ],
                },
          )
        }
        if (host === 'custom.invalid') assert.equal(body.tools, undefined)
        else assert.equal(body.tools.length, 1)
        assert.deepEqual(
          body.tool_choice,
          anthropic ? { type: 'none' } : host === 'custom.invalid' ? undefined : 'none',
        )
        if (anthropic) {
          assert.equal(body.messages.at(-2).content[0].signature, 'proof')
          assert.equal(body.messages.at(-1).content[0].tool_use_id, 'p')
          return Response.json({
            content: [{ type: 'text', text: 'done' }],
            stop_reason: 'end_turn',
          })
        }
        if (host !== 'api.openai.com')
          assert.equal(body.messages.at(-2).reasoning_content, 'opaque')
        assert.equal(body.messages.at(-1).tool_call_id, 'p')
        return Response.json({ choices: [{ message: { content: 'done' }, finish_reason: 'stop' }] })
      },
    })
    const app = await createHarness({ model, steps: 2 })
    try {
      assert.equal((await app.agent.run('report')).answer, 'done')
      assert.equal(n, 2)
    } finally {
      await app.fiber.dispose()
    }
  }
})
