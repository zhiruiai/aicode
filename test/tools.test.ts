import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { defineTool, type Tool } from '../src/contracts.ts'
import { boot } from '../src/core/index.ts'
import { permissions, register, toolkit } from '../src/plugins/tools.ts'

const signal = new AbortController().signal

test('one read per contiguous batch segment even across concurrency waves, never across writes', async (t) => {
  const log: string[] = []
  const tool = (access: 'read' | 'write') =>
    defineTool({
      name: access,
      access,
      description: access,
      schema: z.strictObject({ file: z.string() }),
      run({ file }) {
        log.push(file)
        return file + log.length
      },
    })
  const app = await boot([
    permissions({ write: true }),
    toolkit(2),
    register('fixture', [tool('read'), tool('write')]),
  ])
  t.after(app.fiber.dispose)
  const calls = ['a', 'b', 'c', 'a', 'save', 'a'].map((file, i) => ({
    id: String(i),
    name: file === 'save' ? 'write' : 'read',
    arguments: JSON.stringify({ file }),
  }))
  const results = await app.tools.batch(calls, signal)
  assert.deepEqual(log, ['a', 'b', 'c', 'save', 'a'])
  assert.deepEqual(
    results.map((r) => r.id),
    calls.map((c) => c.id),
  )
  assert.equal(results[3]!.content, results[0]!.content)
  assert.notEqual(results[5]!.content, results[0]!.content)
  await app.tools.batch([calls[0]!], signal)
  assert.equal(log.length, 6)
})

test('repeated release cannot unregister a later mount of the same tool', async (t) => {
  const app = await boot([permissions(), toolkit()])
  t.after(app.fiber.dispose)
  const tool = defineTool({
    name: 'probe',
    access: 'read',
    description: 'probe',
    schema: z.strictObject({}),
    run: () => 'ok',
  })
  const old = app.tools.add(tool)
  old()
  const current = app.tools.add(tool)
  old()
  assert.equal(app.tools.specs()[0]?.name, 'probe')
  current()
  assert.deepEqual(app.tools.specs(), [])
})

test('read batches overlap, a write is a barrier, and unload removes all registrations', async (t) => {
  const log: string[] = []
  function probe(access: Tool['access']) {
    return defineTool({
      name: access,
      description: access,
      access,
      schema: z.strictObject({ n: z.number() }),
      async run({ n }) {
        log.push('start' + n)
        await delay(n === 0 ? 20 : 1)
        log.push('end' + n)
        return String(n)
      },
    })
  }
  const app = await boot([permissions({ write: true }), toolkit(2)])
  t.after(app.fiber.dispose)
  const mount = app.use(register('probes', [probe('read'), probe('write'), probe('exec')]))
  await mount
  assert.deepEqual(
    app.tools.specs().map((x) => x.name),
    ['read', 'write'],
  )
  const calls = ['read', 'read', 'write', 'read', 'exec', 'missing'].map((name, n) => ({
    name,
    id: String(n),
    arguments: JSON.stringify({ n }),
  }))
  const results = await app.tools.batch(calls, signal)
  assert.deepEqual(
    results.slice(0, 4).map((x) => x.content),
    ['0', '1', '2', '3'],
  )
  assert.ok(results.slice(4).every((x) => !x.ok))
  assert.deepEqual(log, ['start0', 'start1', 'end1', 'end0', 'start2', 'end2', 'start3', 'end3'])
  await mount.dispose()
  assert.deepEqual(app.tools.specs(), [])
})

test('mutations from concurrent sessions are exclusive and cancellation drains in-flight reads', async (t) => {
  let n = 0
  let peak = 0
  const probe = defineTool({
    name: 'change',
    access: 'write',
    description: 'probe',
    schema: z.strictObject({}),
    async run() {
      peak = Math.max(peak, ++n)
      await delay(15)
      n--
      return 'done'
    },
  })
  const app = await boot([permissions({ write: true }), toolkit(), register('probe', [probe])])
  t.after(app.fiber.dispose)
  const call = { name: 'change', id: '1', arguments: '{}' }
  await Promise.all([app.tools.batch([call], signal), app.tools.batch([call], signal)])
  assert.equal(peak, 1)
  const cancelled = new AbortController()
  let finished = false
  const read = defineTool({
    name: 'probe',
    access: 'read',
    description: 'probe',
    schema: z.strictObject({ ms: z.number() }),
    async run({ ms }) {
      await delay(ms)
      if (ms === 20) finished = true
      return 'done'
    },
  })
  await app.use(register('reads', [read]))
  const task = app.tools.batch(
    [1, 20].map((ms) => ({ name: 'probe', id: String(ms), arguments: JSON.stringify({ ms }) })),
    cancelled.signal,
  )
  setTimeout(() => cancelled.abort(), 0)
  await assert.rejects(task)
  assert.ok(finished)
})

test('identical reads share work but retain separate IDs and forged writes are denied', async (t) => {
  let executions = 0
  const first = defineTool({
    name: 'query',
    access: 'read',
    description: 'q',
    schema: z.strictObject({}),
    run: () => String(++executions),
  })
  const app = await boot([
    toolkit(),
    permissions(),
    register('tools', [first, { ...first, name: 'put', access: 'write' }]),
  ])
  t.after(app.fiber.dispose)
  const calls = ['query', 'query', 'put', 'query'].map((name, i) => ({
    id: String(i),
    name,
    arguments: '{}',
  }))
  const results = await app.tools.batch(calls, signal)
  assert.deepEqual(
    results.map(({ id, content }) => [id, content]),
    [
      ['0', '1'],
      ['1', '1'],
      ['2', 'Error: tool unavailable or denied'],
      ['3', '2'],
    ],
  )
  assert.equal(executions, 2)
})

test('queued cancellation can return without waiting for a different session', async (t) => {
  const release = Promise.withResolvers<string>()
  const started = Promise.withResolvers<void>()
  const gate = defineTool({
    name: 'wait',
    description: 'gate',
    access: 'read',
    schema: z.strictObject({}),
    async run() {
      started.resolve()
      return release.promise
    },
  })
  const app = await boot([permissions(), toolkit(), register('gates', [gate])])
  t.after(app.fiber.dispose)
  const calls = [{ id: 'wait', name: 'wait', arguments: '{}' }]
  const running = app.tools.batch(calls, signal)
  await started.promise
  const controller = new AbortController()
  const queued = app.tools.batch(calls, controller.signal)
  controller.abort()
  try {
    assert.equal(
      await Promise.race([
        assert.rejects(queued, { name: 'AbortError' }).then(() => true),
        delay(100, false),
      ]),
      true,
    )
  } finally {
    release.resolve('ok')
    await running
  }
})
