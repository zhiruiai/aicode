import assert from 'node:assert/strict'
import { test } from 'node:test'
import { z } from 'zod'
import { type Model, defineTool } from '../src/contracts.ts'
import { boot, provide } from '../src/core/index.ts'
import { agent } from '../src/plugins/agent.ts'
import { contextWindow } from '../src/plugins/context.ts'
import { database, sessions } from '../src/plugins/state.ts'
import { permissions, register, toolkit } from '../src/plugins/tools.ts'

const ping = defineTool({
  name: 'ping',
  description: 'probe',
  access: 'read',
  schema: z.strictObject({}),
  run: () => 'pong',
})
function setup(model: Model, limits = {}) {
  return boot([
    agent(limits),
    provide('model', model),
    toolkit(),
    permissions(),
    register('probe', [ping]),
    contextWindow(),
    database(),
    sessions,
  ])
}

test('loop corrects invalid tool arguments and reports usage and progress', async (t) => {
  let count = 0
  const app = await setup({
    async complete({ messages, onText }) {
      const usage = { input: 10, output: 5, cached: 2 }
      const last = messages.at(-1)?.content ?? ''
      count++
      if (count === 1) assert.equal(last, 'task')
      if (count === 2) assert.match(last, /Error:/)
      if (count === 3) {
        assert.equal(last, 'pong')
        onText('done')
        return { content: 'done', calls: [], usage }
      }
      return {
        content: '',
        calls: [{ id: 'ping' + count, name: 'ping', arguments: count === 1 ? '{' : '{}' }],
        usage,
      }
    },
  })
  t.after(app.fiber.dispose)
  const stream: string[] = []
  app.on('agent/event', (e) => {
    if (e.type === 'text') stream.push(e.text)
  })
  const result = await app.agent.run('task', { session: 's' })
  assert.equal(result.answer, 'done')
  assert.deepEqual(result.usage, { input: 30, output: 15, cached: 6 })
  assert.equal(result.steps, 3)
  assert.deepEqual(stream, ['done'])
  assert.deepEqual(app.sessions.history('s'), [{ prompt: 'task', answer: 'done' }])
})

test('a failing finish observer cannot change a committed turn or mask a model error', async (t) => {
  const failure = new Error('model failed')
  const app = await setup({
    async complete({ messages }) {
      if (messages.at(-1)?.content.endsWith('fail')) throw failure
      return { content: 'done', calls: [] }
    },
  })
  t.after(app.fiber.dispose)
  let warnings = 0
  app.logger.exporter({
    export({ type, args }) {
      if (type === 'warn' && String(args[0]).includes('agent/finish')) warnings++
    },
  })
  app.on('agent/finish', () => {
    throw new Error('observer failed')
  })
  const options = { session: 'work' }
  assert.equal((await app.agent.run('save', options)).answer, 'done')
  await assert.rejects(app.agent.run('fail', options), (error) => error === failure)
  assert.deepEqual(app.sessions.history('work'), [{ prompt: 'save', answer: 'done' }])
  assert.equal(warnings, 2)
})

test('rejects an unrepresentable tool transaction before mutations', async (t) => {
  let writes = 0
  const write = defineTool({
    name: 'change',
    access: 'write',
    description: 'probe',
    schema: z.strictObject({ data: z.string() }),
    run() {
      writes++
      return 'ok'
    },
  })
  const model: Model = {
    async complete() {
      return {
        content: '',
        calls: [{ id: '1', name: 'change', arguments: JSON.stringify({ data: 'a'.repeat(4000) }) }],
      }
    },
  }
  const app = await boot([
    agent(),
    provide('model', model),
    toolkit(),
    permissions({ write: true }),
    register('probe', [write]),
    contextWindow(800),
    database(),
    sessions,
  ])
  t.after(app.fiber.dispose)
  await assert.rejects(app.agent.run('change'), /context/)
  assert.equal(writes, 0)
})

test('budgets, abort and stalled loops prevent runaway calls', async (t) => {
  let requests = 0
  const model: Model = {
    async complete() {
      requests++
      return { content: '', calls: [{ id: String(requests), name: 'ping', arguments: '{}' }] }
    },
  }
  const app = await setup(model)
  const tiny = await setup(model, { budget: 1 })
  t.after(app.fiber.dispose)
  t.after(tiny.fiber.dispose)
  await assert.rejects(tiny.agent.run('x'), /budget/)
  await assert.rejects(app.agent.run('x', { signal: AbortSignal.abort() }), { name: 'AbortError' })
  assert.equal(requests, 0)
  await assert.rejects(app.agent.run('x'), /repeated/)
  assert.equal(requests, 3)
})

test('a model can change course before a repeated batch would stop the task', async (t) => {
  let n = 0
  const app = await setup({
    async complete({ messages }) {
      if (++n < 3) return { content: '', calls: [{ name: 'ping', id: String(n), arguments: '{}' }] }
      assert.match(messages.at(-1)!.content, /repeated.*third identical/i)
      return { content: 'done', calls: [] }
    },
  })
  t.after(app.fiber.dispose)
  assert.equal((await app.agent.run('inspect')).steps, 3)
})

test('a single empty completion after tools recovers inside the shared budget without replaying actions', async (t) => {
  let step = 0,
    completed = 0
  const app = await setup(
    {
      async complete({ messages, finalAnswerOnly }) {
        const usage = { input: 25, output: 1, cached: 0 }
        if (++step === 1)
          return { calls: [{ id: 'value', name: 'ping', arguments: '{}' }], content: '', usage }
        if (step === 2) return { calls: [], content: '', usage }
        assert.equal(finalAnswerOnly, true)
        assert.equal(messages.filter((m) => m.role === 'tool').length, 1)
        assert.match(messages.at(-1)!.content, /pong.*empty/is)
        return { calls: [], content: 'done', usage }
      },
    },
    { steps: 3 },
  )
  t.after(app.fiber.dispose)
  app.on('tool/end', () => {
    completed++
  })
  const result = await app.agent.run('task')
  assert.equal(completed, 1)
  assert.equal(result.steps, 3)
  assert.equal(result.usage.input, 75)
})

test('recovery cannot turn a stream of empty replies into an open-ended retry', async (t) => {
  let attempts = 0
  const app = await setup({
    async complete() {
      return {
        calls: ++attempts === 1 ? [{ name: 'ping', arguments: '{}', id: 'a' }] : [],
        content: '',
      }
    },
  })
  t.after(app.fiber.dispose)
  await assert.rejects(app.agent.run('first', { session: 'test' }), /empty/i)
  assert.equal(attempts, 3)
  assert.deepEqual(app.sessions.history('test'), [])
  await assert.rejects(app.agent.run('new'), /empty/i)
  assert.equal(attempts, 4)
})

test('disposing the host aborts live turns and waits for model teardown', async () => {
  const started = Promise.withResolvers<void>()
  let stopped = false
  const app = await setup({
    async complete({ signal }) {
      started.resolve()
      await new Promise<void>((resolve) =>
        signal.addEventListener('abort', () => resolve(), { once: true }),
      )
      await new Promise<void>((resolve) => setImmediate(resolve))
      stopped = true
      signal.throwIfAborted()
      return { content: 'unreachable', calls: [] }
    },
  })
  const run = assert.rejects(app.agent.run('cancel me'), { name: 'AbortError' })
  await started.promise
  await app.fiber.dispose()
  assert.ok(stopped)
  await run
})

test('warns a tool-using model when only the final answer fits in the step limit', async (t) => {
  const app = await setup(
    {
      async complete({ messages }) {
        if (messages.length === 2)
          return { content: '', calls: [{ id: 'p', name: 'ping', arguments: '{}' }] }
        assert.match(messages[0]!.content, /final answer/i)
        assert.equal(messages.at(-1)!.content, 'pong')
        return { content: 'done', calls: [] }
      },
    },
    { steps: 2 },
  )
  t.after(app.fiber.dispose)
  assert.equal((await app.agent.run('task')).steps, 2)
})
