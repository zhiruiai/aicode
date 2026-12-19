import assert from 'node:assert/strict'
import { mkdir, mkdtempDisposable, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { boot, createHarness, database, evolution, learning } from '../src/index.ts'

const argv = ['node', '--test']
const repair = { inspect: 'read', change: 'edit' }
const secret = 'private_fixture_source'
const call = (name: string, args: object) => ({ name, id: name, arguments: JSON.stringify(args) })
const model = {
  async complete(): Promise<never> {
    throw Error('unexpected model request')
  },
}

async function fixture(root: string, databasePath?: string, allow = [argv], write = true) {
  const app = await createHarness({ root, databasePath, model, allow, write })
  const notes = () => {
    const hints: string[] = []
    app.emit('prompt/extend', hints, app.tools.specs())
    return hints.join('\n')
  }
  function open() {
    const ctrl = new AbortController()
    const { signal } = ctrl
    app.emit('agent/open', signal, { prompt: secret, mask: (s) => s, attachments: false })
    const check = (ok: boolean, executed = true, name = argv) =>
      app.emit('verification/end', ok, name, signal, executed)
    const tool = (name: string, ok = true) =>
      app.emit(
        'tool/end',
        call(name, { path: secret }),
        {
          ok,
          id: name,
          content: secret,
          access: name === 'edit' ? 'write' : 'read',
        },
        signal,
      )
    const finish = (ok = true) => app.emit('agent/finish', signal, ok)
    function fix() {
      check(false)
      tool('read')
      tool('edit')
      check(true)
    }
    return { check, tool, finish, fix, abort: () => ctrl.abort() }
  }
  function train() {
    const t = open()
    t.fix()
    t.finish()
  }
  return { app, open, train, notes, [Symbol.asyncDispose]: app.fiber.dispose }
}

test('confirmed repairs require real failed checks, inspected edits and two later tasks', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'aicode-repair-'))
  const path = 'source.test.mjs'
  const bad = 'throw Error("' + secret + '")'
  const run = call('run', { program: 'node', args: ['--test'] })
  const calls: ReturnType<typeof call>[] = []
  const app = await createHarness({
    root: dir.path,
    write: true,
    allow: [argv],
    model: {
      async complete() {
        const next = calls.shift()
        return next ? { content: '', calls: [next] } : { content: 'done', calls: [] }
      },
    },
  })
  try {
    const results: boolean[] = []
    app.on('command/end', (ok) => {
      results.push(ok)
    })
    for (let i = 0; i < 3; i++) {
      await writeFile(join(dir.path, path), bad)
      calls.push(
        run,
        call('read', { path }),
        call('edit', { path, old: bad, new: 'export {}' }),
        run,
      )
      await app.agent.run('repair')
      assert.deepEqual(app.evolution.list(), [
        {
          checks: ['node --test'],
          repair,
          status: i === 2 ? 'active' : 'candidate',
          confirmations: i,
          failures: 0,
        },
      ])
      const notes: string[] = []
      app.emit('prompt/extend', notes, app.tools.specs())
      assert.equal(
        notes.some((note) => note.includes('read') && note.includes('edit')),
        i === 2,
      )
      assert(!JSON.stringify([notes, app.evolution.list(), app.lessons.list()]).includes(secret))
    }
    assert.deepEqual(results, [false, true, false, true, false, true])
  } finally {
    await app.fiber.dispose()
  }
})

test('only an active permitted repair matching the exact automatic check advises against reruns', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'aicode-advice-'))
  const databasePath = join(dir.path, 'history.sqlite')
  await using seed = await fixture(dir.path, databasePath)
  async function system(verify?: string[], allow = [argv]) {
    let text = ''
    const app = await createHarness({
      root: dir.path,
      databasePath,
      write: true,
      allow,
      verify,
      model: {
        async complete({ messages }) {
          text = messages[0]?.content ?? ''
          return { content: 'done', calls: [] }
        },
      },
    })
    await using _cleanup = { [Symbol.asyncDispose]: app.fiber.dispose }
    await app.agent.run('Review project configuration')
    return text
  }
  seed.train()
  seed.train()
  assert.doesNotMatch(await system(argv), /past repairs used|Verification passed/)
  seed.train()
  const matched = await system(argv)
  assert.match(matched, /node --test.*directly.*past repairs used read.*edit/)
  assert.match(matched, /Verification passed.*Do not rerun.*unless.*user/)
  assert.doesNotMatch(matched, /and recheck/)
  for (const other of [undefined, [...argv, secret], ['node --test']]) {
    const fallback = await system(other)
    assert.match(fallback, /past repairs used read.*edit and recheck/)
    assert.doesNotMatch(fallback, /Verification passed/)
    assert(!fallback.includes(secret))
  }
  assert.doesNotMatch(await system(argv, []), /node --test|past repairs used|Verification passed/)
  assert.equal(seed.app.evolution.rollback(), true)
  assert.doesNotMatch(await system(argv), /past repairs used|Verification passed/)
})

test('denials, unlaunched checks, retry-only passes and overlapping discovery never validate a repair', async () => {
  await using f = await fixture(process.cwd())
  for (const absent of [
    'launch',
    'read',
    'edit',
    'pass',
    'success',
    'abort',
    'resolved',
    'stale',
  ]) {
    const t = f.open()
    t.check(false, absent !== 'launch')
    if (absent === 'resolved') t.check(true)
    t.tool('read', absent !== 'read')
    t.tool('edit', absent !== 'edit')
    if (absent !== 'pass') t.check(true)
    if (absent === 'stale') {
      t.tool('edit')
      t.check(true)
    }
    if (absent === 'abort') t.abort()
    t.finish(absent !== 'success')
  }
  assert.deepEqual(f.app.evolution.list(), [])
  const early = f.open()
  const first = f.open()
  first.fix()
  first.fix()
  first.finish()
  first.finish()
  early.fix()
  early.finish()
  const pass = f.open()
  pass.check(true)
  pass.finish()
  assert.equal(f.app.evolution.list()[0]?.confirmations, 0)
  f.train()
  assert.equal(f.app.evolution.list()[0]?.confirmations, 1)
  assert.doesNotMatch(f.notes(), /read.*edit/)
})

test('a failed check retires a repair, restores a safe fallback, and respects manual rollback', async () => {
  await using f = await fixture(process.cwd(), undefined, [
    argv,
    ['npm', 'test'],
    ['npm', 'run', 'lint'],
  ])
  for (let i = 0; i < 3; i++) {
    const other = f.open()
    other.check(true, true, ['npm', 'test'])
    other.check(true, true, ['npm', 'run', 'lint'])
    other.finish()
  }
  for (let i = 0; i < 3; i++) f.train()
  assert.match(f.notes(), /node --test.*read.*edit/)
  const failed = f.open()
  failed.check(false)
  failed.tool('read')
  failed.tool('edit')
  failed.check(false)
  failed.finish(false)
  assert.match(f.notes(), /npm test then npm run lint/)
  assert.equal(f.app.evolution.list().find((s) => s.repair)?.status, 'retired')
  assert.deepEqual(f.app.evolution.list().find((s) => s.repair)?.outcomes, {
    passes: 3,
    failures: 1,
  })
  for (let i = 0; i < 3; i++) f.train()
  assert.doesNotMatch(f.notes(), /read.*edit/)
  assert.equal(f.app.evolution.rollback(), true)
  f.app.evolution.reset()
  for (let i = 0; i < 3; i++) f.train()
  assert.equal(f.app.evolution.rollback(), true)
  assert.doesNotMatch(f.notes(), /read.*edit/)
})

test('a shared database keeps roots separate across restarts, permissions and resets', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'aicode-projects-'))
  const db = join(dir.path, 'history.sqlite')
  const other = join(dir.path, 'other')
  await mkdir(other)
  {
    await using a = await fixture(dir.path, db)
    for (let i = 0; i < 3; i++) a.train()
  }
  await using b = await fixture(other, db)
  assert.deepEqual(b.app.lessons.list(), [])
  assert.deepEqual(b.app.evolution.list(), [])
  b.train()
  b.app.lessons.reset()
  b.app.evolution.reset()
  await using restricted = await fixture(dir.path, db, [])
  assert.equal(restricted.notes(), '')
  await using readOnly = await fixture(dir.path, db, [argv], false)
  assert.doesNotMatch(readOnly.notes(), /read.*edit/)
  await using a = await fixture(dir.path, db)
  assert.match(a.notes(), /node --test.*read.*edit/)
})

test('legacy checks and strategies are retained for one project only', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'aicode-legacy-'))
  const db = join(dir.path, 'legacy.sqlite')
  const old = await boot([database(db), learning, evolution])
  try {
    for (let i = 0; i < 3; i++) {
      const signal = new AbortController().signal
      old.emit('agent/open', signal, { prompt: 'test', mask: (s) => s, attachments: false })
      old.emit('command/end', true, argv, signal)
      old.emit('command/end', true, ['npm', 'test'], signal)
      old.emit('agent/finish', signal, true)
    }
  } finally {
    await old.fiber.dispose()
  }
  await using a = await fixture(dir.path, db)
  assert.equal(a.app.evolution.list()[0]?.status, 'active')
  assert.equal(a.app.lessons.top().length, 2)
  await using b = await fixture(process.cwd(), db)
  assert.deepEqual(b.app.lessons.top(), [])
  assert.deepEqual(b.app.evolution.list(), [])
})

test('custom run reports and forged tool names never become repair suggestions', async (t) => {
  const app = await boot([database(), learning, evolution])
  t.after(app.fiber.dispose)
  const signal = new AbortController().signal
  app.emit('agent/open', signal, { prompt: secret, mask: (s) => s, attachments: false })
  const run = call('run', { program: 'node', args: ['--test'] })
  app.emit('tool/end', run, { id: 'run', ok: false, content: secret }, signal)
  for (const name of ['read', 'edit'])
    app.emit(
      'tool/end',
      call(name, {}),
      { id: name, ok: true, access: name === 'read' ? 'read' : 'write', content: secret },
      signal,
    )
  app.emit('tool/end', run, { id: 'run', ok: true, content: secret }, signal)
  app.emit('agent/finish', signal, true)
  assert.deepEqual(app.evolution.list(), [])
  const forged = {
    checks: ['node --test'],
    status: 'active',
    confirmations: 2,
    failures: 0,
    repair: { inspect: 'read', change: secret },
  }
  app.db.prepare('INSERT OR REPLACE INTO evolution VALUES (1, ?)').run(JSON.stringify([forged]))
  assert.deepEqual(app.evolution.list(), [])
  const hints: string[] = []
  app.emit(
    'prompt/extend',
    hints,
    ['run', 'read', secret].map((name) => ({ name, description: '', parameters: {} })),
  )
  assert(!hints.join('').includes(secret))
})
