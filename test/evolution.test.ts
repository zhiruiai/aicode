import assert from 'node:assert/strict'
import { mkdtempDisposable, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { boot, provide } from '../src/core/index.ts'
import { agent } from '../src/plugins/agent.ts'
import { contextWindow } from '../src/plugins/context.ts'
import { evolution } from '../src/plugins/evolution.ts'
import { database, sessions } from '../src/plugins/state.ts'
import { permissions, register, toolkit } from '../src/plugins/tools.ts'
import { createHarness } from '../src/preset.ts'

async function fixture(path?: string) {
  const app = await boot([database(path), evolution])
  function finish(checks: string[], success = true) {
    const signal = new AbortController().signal
    for (const call of checks.map(runCall)) {
      app.emit('tool/end', call, { id: call.id, ok: true, content: 'private output' }, signal)
    }
    app.emit('agent/finish', signal, success)
  }
  function notes(run = true) {
    const notes: string[] = []
    app.emit('prompt/extend', notes, run ? [{ name: 'run', description: '', parameters: {} }] : [])
    return notes.join('\n')
  }
  return { app, finish, notes, [Symbol.asyncDispose]: app.fiber.dispose }
}

const checks = ['npm run lint', 'npm test']

function runCall(command: string, index: number) {
  const [program, ...args] = command.split(' ')
  return { id: String(index), name: 'run', arguments: JSON.stringify({ program, args }) }
}

test('promotion needs two later successful tasks, with one vote per ordered trace', async () => {
  await using f = await fixture()
  const strategy = f.app.evolution
  f.finish(checks, false)
  f.finish(['npm test', 'npm test'])
  assert.deepEqual(strategy.list(), [])
  f.finish([...checks, ...checks])
  assert.deepEqual(strategy.list(), [
    { checks, status: 'candidate', confirmations: 0, failures: 0 },
  ])
  f.finish(checks.toReversed())
  f.finish(checks)
  assert.equal(f.notes(), '')
  f.finish(checks)
  assert.match(f.notes(), /npm run lint.*npm test/)
  assert.equal(f.notes(false), '')
  assert.equal(strategy.list().find((s) => s.status === 'active')?.confirmations, 2)
})

for (const legacy of [false, true]) {
  test(
    'overlapping discovery cannot promote a sequence' + (legacy ? ' without agent/open' : ''),
    async () => {
      await using f = await fixture()
      const signals = Array.from({ length: 3 }, () => new AbortController().signal)
      for (const signal of signals) {
        if (legacy) f.app.emit('verification/end', true, checks[0]!.split(' '), signal)
        else
          f.app.emit('agent/open', signal, { prompt: 'test', mask: (s) => s, attachments: false })
      }
      for (const signal of signals) {
        for (const check of checks) f.app.emit('verification/end', true, check.split(' '), signal)
        f.app.emit('agent/finish', signal, true)
      }
      assert.equal(f.app.evolution.list()[0]?.confirmations, 0)
      f.finish(checks)
      assert.equal(f.notes(), '')
      f.finish(checks)
      assert.match(f.notes(), /npm run lint then npm test/)
    },
  )
}

test('a failed check still retires a sequence discovered by an overlapping task', async () => {
  await using f = await fixture()
  const signal = new AbortController().signal
  f.app.emit('agent/open', signal, { prompt: 'test', mask: (s) => s, attachments: false })
  f.finish(checks)
  for (const check of checks)
    f.app.emit('verification/end', check !== 'npm test', check.split(' '), signal)
  f.app.emit('agent/finish', signal, false)
  assert.equal(f.app.evolution.list()[0]?.status, 'retired')
})

test('regressions retire every affected sequence, restoring only a still-passing standby', async () => {
  await using f = await fixture()
  for (const names of [checks, ['npm run build', 'npm test']]) {
    for (let i = 0; i < 3; i++) f.finish(names)
  }
  assert.match(f.notes(), /npm run build.*npm test/)
  const signal = new AbortController().signal
  f.app.emit('verification/end', false, ['npm', 'run', 'build'], signal)
  f.app.emit('agent/finish', signal, false)
  assert.match(f.notes(), /npm run lint.*npm test/)
  assert.doesNotMatch(f.notes(), /build/)
  assert.equal(f.app.evolution.list().find((s) => s.status === 'retired')?.failures, 1)
  assert.equal(f.app.evolution.rollback(), true)
  assert.equal(f.app.evolution.rollback(), false)
  assert.equal(f.notes(), '')
})

test('failed candidates stay retired even when the same checks subsequently pass', async () => {
  await using f = await fixture()
  f.finish(checks)
  const signal = new AbortController().signal
  f.app.emit('verification/end', false, ['npm', 'test'], signal)
  f.app.emit('agent/finish', signal, false)
  f.finish(checks)
  f.finish(checks)
  assert.equal(f.notes(), '')
})

test('manual rollback restores a valid standby and a shared regression cannot revive one', async () => {
  await using f = await fixture()
  const build = ['npm run build', 'npm test']
  const verify = ['npm run verify', 'npm test']
  for (const sequence of [checks, build]) {
    for (let i = 0; i < 3; i++) f.finish(sequence)
  }
  assert.equal(f.app.evolution.rollback(), true)
  assert.match(f.notes(), /npm run lint.*npm test/)
  for (let i = 0; i < 3; i++) f.finish(verify)
  const signal = new AbortController().signal
  f.app.emit('verification/end', false, ['npm', 'test'], signal)
  f.app.emit('agent/finish', signal, false)
  assert.equal(f.notes(), '')
  assert.ok(f.app.evolution.list().every((s) => s.status === 'retired'))
})

test('parallel traces stay separate, retries count once, and aborted tasks do not train', async () => {
  await using f = await fixture()
  const a = new AbortController()
  const b = new AbortController()
  f.app.emit('verification/end', false, ['npm', 'test'], a.signal)
  f.app.emit('verification/end', true, ['npm', 'run', 'lint'], b.signal)
  f.app.emit('verification/end', true, ['npm', 'test'], a.signal)
  f.app.emit('agent/finish', a.signal, true)
  f.app.emit('verification/end', true, ['npm', 'run', 'build'], b.signal)
  b.abort()
  f.app.emit('agent/finish', b.signal, false)
  assert.deepEqual(f.app.evolution.list(), [])
  const signal = new AbortController().signal
  f.app.emit('verification/end', true, ['npm', 'run', 'lint'], signal)
  f.app.emit('verification/end', false, ['npm', 'test'], signal)
  f.app.emit('verification/end', true, ['npm', 'test'], signal)
  f.app.emit('agent/finish', signal, true)
  for (const check of checks) f.app.emit('verification/end', true, check.split(' '), signal)
  f.app.emit('agent/finish', signal, true)
  assert.deepEqual(f.app.evolution.list(), [
    { checks, status: 'candidate', confirmations: 0, failures: 0 },
  ])
})

test('only approved names survive restarts and reset clears in-flight evidence', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'aicode-evolve-'))
  const path = join(dir.path, 'app.sqlite')
  {
    await using f = await fixture(path)
    for (let i = 0; i < 3; i++) f.finish([...checks, 'npm test --token=secret', 'private output'])
  }
  await using f = await fixture(path)
  assert.match(f.notes(), /npm run lint.*npm test/)
  assert.doesNotMatch(JSON.stringify(f.app.evolution.list()), /secret|private/)
  const signal = new AbortController().signal
  for (const check of checks) f.app.emit('verification/end', true, check.split(' '), signal)
  f.app.evolution.reset()
  f.app.emit('agent/finish', signal, true)
  assert.deepEqual(f.app.evolution.list(), [])
})

test('the agent sees advice only after three turns and never runs checks automatically', async (t) => {
  const calls = checks.map(runCall)
  let runs = 0
  const app = await boot([
    database(),
    sessions,
    evolution,
    permissions({ exec: true }),
    toolkit(),
    contextWindow(),
    agent(),
    register('fixture', [
      {
        name: 'run',
        description: '',
        parameters: {},
        access: 'exec',
        async execute() {
          runs++
          return 'passed'
        },
      },
    ]),
    provide('model', {
      async complete({ messages }) {
        const advice = messages[0]?.content.includes('npm run lint then npm test')
        if (advice) return { content: 'suggested', calls: [] }
        return messages.at(-1)?.role === 'tool'
          ? { content: 'finished', calls: [] }
          : { content: '', calls }
      },
    }),
  ])
  t.after(app.fiber.dispose)
  for (let i = 0; i < 3; i++) assert.equal((await app.agent.run('check')).answer, 'finished')
  assert.equal((await app.agent.run('read only')).answer, 'suggested')
  assert.equal(runs, 6)
})

test('restricted run hints respect exact argv and only executed checks can regress', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'aicode-policy-'))
  const path = join(dir.path, 'state.sqlite')
  await writeFile(join(dir.path, 'failing.test.mjs'), "throw new Error('expected fixture failure')")
  async function project(allow: string[][]) {
    const app = await createHarness({
      root: dir.path,
      databasePath: path,
      allow,
      model: {
        async complete() {
          throw new Error('Unexpected model request')
        },
      },
    })
    function notes() {
      const notes: string[] = []
      app.emit('prompt/extend', notes, app.tools.specs())
      return notes.join('\n')
    }
    async function attempt(extra: object = {}) {
      const signal = new AbortController().signal
      const [outcome] = await app.tools.batch(
        [
          {
            name: 'run',
            id: 'x',
            arguments: JSON.stringify({ program: 'node', args: ['--test'], ...extra }),
          },
        ],
        signal,
      )
      app.emit('agent/finish', signal, false)
      assert.equal(outcome?.ok, false)
      return outcome?.content ?? ''
    }
    return { app, notes, attempt, [Symbol.asyncDispose]: app.fiber.dispose }
  }
  {
    await using f = await project([])
    for (let i = 0; i < 3; i++) {
      const signal = new AbortController().signal
      for (const argv of [
        ['npm', 'run', 'lint'],
        ['node', '--test'],
      ])
        f.app.emit('verification/end', true, argv, signal)
      f.app.emit('agent/finish', signal, true)
    }
    assert.equal(f.notes(), '')
    assert.match(await f.attempt(), /allowlist/)
    assert.equal(f.app.evolution.list()[0]?.status, 'active')
    assert.ok(f.app.lessons.top().includes('node --test'))
  }
  {
    await using f = await project([
      ['npm', 'run lint'],
      ['node', '--test'],
    ])
    assert.match(f.notes(), /node --test/)
    assert.doesNotMatch(f.notes(), /lint/)
    await f.attempt({ extra: 'not a parameter' })
    assert.equal(f.app.evolution.list()[0]?.status, 'active')
    assert.match(f.notes(), /node --test/)
    assert.match(await f.attempt(), /exit 1/)
    assert.equal(f.app.evolution.list()[0]?.status, 'retired')
    assert.equal(f.notes(), '')
  }
})
