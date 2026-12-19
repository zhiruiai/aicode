import assert from 'node:assert/strict'
import { mkdtempDisposable } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  boot,
  createHarness,
  database,
  evolution,
  learning,
  permissions,
  register,
  toolkit,
} from '../src/index.ts'

const checks = ['npm run lint', 'npm test']
const invoke = (name: string, args: object) => ({ id: '1', name, arguments: JSON.stringify(args) })
const done = { content: 'done', calls: [] }
async function fixture(path?: string) {
  const app = await boot([database(path), learning, evolution])
  function open() {
    const ctrl = new AbortController()
    app.emit('agent/open', ctrl.signal, { prompt: 'test', mask: (s) => s, attachments: false })
    return {
      check: (command: string, ok = true) =>
        app.emit('verification/end', ok, command.split(' '), ctrl.signal),
      finish: (success = true) => app.emit('agent/finish', ctrl.signal, success),
      abort: () => ctrl.abort(),
    }
  }
  function advice() {
    const notes: string[] = []
    app.emit('prompt/extend', notes, [{ name: 'run', description: '', parameters: {} }])
    return notes.join('\n')
  }
  return { app, open, advice, [Symbol.asyncDispose]: app.fiber.dispose }
}

test('real automatic checks and a manual retry after a repair count as one task', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'aicode-train-'))
  const path = 'sample.test.mjs'
  const bad = 'throw Error("fixture failure")'
  const calls = [
    invoke('write', { path, content: bad }),
    invoke('edit', { path, old: bad, new: 'export {}' }),
    invoke('run', { program: 'node', args: ['--test'] }),
  ]
  const app = await createHarness({
    root: dir.path,
    write: true,
    allow: [['node', '--test']],
    verify: ['node', '--test'],
    model: {
      async complete() {
        const call = calls.shift()
        return call ? { content: '', calls: [call] } : done
      },
    },
  })
  const results: boolean[] = []
  app.on('verification/end', (ok) => {
    results.push(ok)
  })
  app.on('command/end', (ok) => {
    results.push(ok)
  })
  try {
    await app.agent.run('repair')
    assert.deepEqual(results, [false, true, true])
    assert.deepEqual(app.lessons.list(), [
      { command: 'node --test', passes: 1, failures: 0, green: true },
    ])
    assert.deepEqual(app.evolution.list(), [])
  } finally {
    await app.fiber.dispose()
  }
})

test('operator denial and cancellation after a real check leave no evidence', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'aicode-train-'))
  const ctrl = new AbortController()
  let approved = false
  const app = await createHarness({
    root: dir.path,
    allow: [['node', '--test']],
    approveCommand: async () => approved,
    model: {
      async complete({ messages }) {
        if (messages.at(-1)?.role === 'tool') return done
        return { content: '', calls: [invoke('run', { program: 'node', args: ['--test'] })] }
      },
    },
  })
  app.on('command/end', () => {
    ctrl.abort()
  })
  try {
    await app.agent.run('denied')
    assert(!ctrl.signal.aborted)
    assert.deepEqual(app.lessons.list(), [])
    approved = true
    await assert.rejects(app.agent.run('cancelled', { signal: ctrl.signal }), {
      name: 'AbortError',
    })
    assert(ctrl.signal.aborted)
    assert.deepEqual(app.lessons.list(), [])
  } finally {
    await app.fiber.dispose()
  }
})

test('only completed evidence advances rankings and promotions across restarts', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'aicode-train-'))
  const path = join(dir.path, 'project.sqlite')
  for (let i = 0; i < 3; i++) {
    await using f = await fixture(path)
    const run = f.open()
    for (let n = 0; n < 4; n++) for (const name of checks) run.check(name)
    run.finish()
    run.check('npm test', false)
    run.finish(false)
    assert.equal(f.app.evolution.list()[0]?.status, i === 2 ? 'active' : 'candidate')
    assert.deepEqual(
      f.app.lessons.list(),
      checks.map((command) => ({ command, passes: i + 1, failures: 0, green: true })),
    )
  }
  await using f = await fixture(path)
  assert.match(f.advice(), /npm run lint then npm test/)
  f.app.emit('verification/end', false, ['npm', 'test'])
  assert.doesNotMatch(f.advice(), /npm test/)
  assert.match(f.advice(), /npm run lint/)
})

test('aborted, reset and failed tasks never grant positive evidence', async () => {
  await using f = await fixture()
  const cancelled = f.open()
  for (const name of checks) cancelled.check(name)
  cancelled.abort()
  cancelled.finish(false)
  assert.deepEqual(f.app.lessons.list(), [])
  const forgotten = f.open()
  forgotten.check('npm test')
  f.app.lessons.reset()
  f.app.evolution.reset()
  for (const name of checks) forgotten.check(name)
  forgotten.finish()
  assert.deepEqual(f.app.lessons.list(), [])
  assert.deepEqual(f.app.evolution.list(), [])
  const failed = f.open()
  failed.check('npm run lint')
  for (let i = 0; i < 3; i++) failed.check('npm test', false)
  failed.finish(false)
  assert.deepEqual(f.app.lessons.list(), [
    { command: 'npm test', passes: 0, failures: 1, green: false },
  ])
})

test('a delayed task cannot overwrite a newer failure from a separate session', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'aicode-train-'))
  const path = join(dir.path, 'state.sqlite')
  await using a = await fixture(path)
  await using b = await fixture(path)
  const stale = a.open()
  stale.check('npm test')
  const recent = b.open()
  recent.check('npm test', false)
  recent.finish(false)
  stale.finish()
  assert.deepEqual(a.app.lessons.list(), [
    { command: 'npm test', passes: 1, failures: 1, green: false },
  ])
  assert.equal(b.advice(), '')
  const repaired = b.open()
  repaired.check('npm test')
  repaired.finish()
  assert.match(a.advice(), /npm test/)
})

test('refusing a custom run before dispatch supplies no failure evidence', async (t) => {
  const app = await boot([
    database(),
    learning,
    evolution,
    permissions({ exec: true }),
    toolkit(1, async () => false),
    register('custom', [
      {
        name: 'run',
        access: 'exec',
        description: '',
        parameters: {},
        async execute() {
          assert.fail('denied command must not run')
        },
      },
    ]),
  ])
  t.after(app.fiber.dispose)
  const signal = new AbortController().signal
  const [outcome] = await app.tools.batch(
    [invoke('run', { program: 'npm', args: ['test'] })],
    signal,
  )
  app.emit('agent/finish', signal, false)
  assert.match(outcome!.content, /denied/)
  assert.deepEqual(app.lessons.list(), [])
})
