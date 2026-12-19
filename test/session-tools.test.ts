import assert from 'node:assert/strict'
import { mkdtempDisposable, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createHarness } from '../src/preset.ts'
import { interactive } from '../src/plugins/console.ts'
import type { ToolCall } from '../src/contracts.ts'
import type { Context } from 'cordis'
import { registerSessions } from '../src/plugins/tui/sessions.ts'

function managed(ctx: Context) {
  return {
    ctx,
    async [Symbol.asyncDispose]() {
      await ctx.fiber.dispose()
    },
  }
}

async function fixture(root: string) {
  await writeFile(join(root, 'sample.ts'), 'private-source')
  let step = 0
  const read: ToolCall = { name: 'read', id: 'provider-id', arguments: '{"path":"sample.ts"}' }
  const app = await createHarness({
    root,
    databasePath: join(root, 'db'),
    plugins: [interactive('main')],
    model: {
      async complete() {
        const usage = { input: 30, output: 10, cached: 5 }
        if (step++ === 0)
          return {
            calls: [read, { name: 'run', id: '2', arguments: '{"program":"private-cli"}' }],
            reasoning: 'private-reasoning',
            content: 'private-note',
            usage,
          }
        if (step === 2)
          return {
            calls: [{ ...read, arguments: '{"path":"private-missing.ts"}' }],
            content: '',
            usage,
          }
        return { calls: [], content: 'done', usage }
      },
    },
  })
  const updates = ['later correction']
  await app.agent.run('inspect', {
    session: 'main',
    modelName: 'fixture/one',
    steer: () => updates.shift(),
  })
  return app
}

test('persisted tool pairs survive a restart without raw tool data and stay out of prompt history', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'aicode-tools-'))
  const app = await fixture(dir.path)
  await app.fiber.dispose()
  await using reopened = managed(
    await createHarness({
      root: dir.path,
      databasePath: join(dir.path, 'db'),
      model: {
        async complete() {
          throw Error('unexpected')
        },
      },
    }),
  )
  const { sessions } = reopened.ctx
  const nodes = sessions.nodes('main', 1)
  assert.deepEqual(
    nodes.map((n) => [n.step, n.kind, n.name]),
    [
      [1, 'call', 'read'],
      [1, 'call', 'unavailable'],
      [1, 'result', 'read'],
      [1, 'result', 'unavailable'],
      [2, 'call', 'read'],
      [2, 'result', 'read'],
    ],
  )
  assert.equal(nodes[0]?.path, 'sample.ts')
  assert.equal(nodes[2]?.ok, true)
  assert.equal(nodes[5]?.ok, false)
  assert.doesNotMatch(JSON.stringify(nodes), /private-|provider-id|Harness:/)
  assert.deepEqual(sessions.history('main'), [
    { prompt: 'inspect\n\nlater correction', answer: 'done' },
  ])
  assert.deepEqual(sessions.export('main'), sessions.history('main'))
  assert.equal(sessions.usage('main').input, 90)
})

test('cloning copies complete pairs; branching at a tool never leaves a dangling parallel call or later answer', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'aicode-tools-'))
  await using app = managed(await fixture(dir.path))
  const { sessions } = app.ctx
  sessions.saveSummary('main', 1, 0, 'too late')
  sessions.fork('main', 'clone', undefined, 'clone')
  assert.deepEqual(sessions.nodes('clone', 1), sessions.nodes('main', 1))
  assert.deepEqual(sessions.usage('clone'), sessions.usage('main'))
  const before = sessions.forkAt('main', 'before', 1, 0)
  assert.equal(before, 'inspect')
  assert.equal(sessions.revision('before'), 0)
  assert.deepEqual(sessions.nodes('before', 1), [])
  sessions.forkAt('main', 'after', 1, 2)
  assert.equal(sessions.nodes('after', 1).length, 4)
  assert.equal(sessions.history('after')[0]?.prompt, 'inspect')
  assert.doesNotMatch(JSON.stringify(sessions.history('after')), /done|later correction|private-/)
  assert.equal(sessions.summary('after'), undefined)
  assert.equal(sessions.usage('after').turns, 0)
  sessions.forkAt('main', 'before-second', 1, 4)
  assert.equal(sessions.nodes('before-second', 1).length, 4)
  assert.match(sessions.history('before-second')[0]!.prompt, /later correction/)
  assert.throws(() => sessions.forkAt('main', 'invalid', 1, 9))
  assert.equal(sessions.has('invalid'), false)
  sessions.rename('after', 'renamed')
  assert.equal(sessions.nodes('renamed', 1).length, 4)
  assert.equal(sessions.history('main')[0]?.answer, 'done')
})

test('JSONL round trips tool nodes and token usage while rejecting unsorted nodes and unexpected data', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'aicode-node-io-'))
  await using app = managed(await fixture(dir.path))
  const { sessions, dialog } = app.ctx
  registerSessions(
    app.ctx,
    {
      async select() {
        return undefined
      },
      setDraft() {},
    },
    dir.path,
    (s) => s,
  )
  await dialog.command('/export chat.jsonl')
  const file = join(dir.path, 'aicode-sessions', 'chat.jsonl')
  const raw = await readFile(file, 'utf8')
  assert.doesNotMatch(raw, /private-|provider-id|Harness:/)
  await dialog.command('/import chat.jsonl restored')
  assert.deepEqual(sessions.nodes('restored', 1), sessions.nodes('main', 1))
  assert.deepEqual(sessions.usage('restored'), sessions.usage('main'))
  const row = JSON.parse(raw)
  assert.equal(row.usage.model, 'fixture/one')
  for (const invalid of [
    { ...row, operations: row.operations.toReversed() },
    { ...row, operations: [{ ...row.operations[0], output: 'prohibited' }] },
    { ...row, operations: [{ ...row.operations[0], promptEnd: 100000 }] },
    { ...row, usage: { ...row.usage, cached: -1 } },
  ]) {
    await writeFile(file, JSON.stringify(invalid))
    await assert.rejects(dialog.command('/import chat.jsonl invalid'))
    assert.equal(sessions.has('invalid'), false)
  }
})

test('session estimates use the recorded model per turn, count cached tokens once and omit unknown rates', async (t) => {
  const previous = process.env.AICODE_PRICES
  t.after(() => {
    if (previous === undefined) delete process.env.AICODE_PRICES
    else process.env.AICODE_PRICES = previous
  })
  await using dir = await mkdtempDisposable(join(tmpdir(), 'aicode-usage-'))
  await using app = managed(await fixture(dir.path))
  const { sessions, agent, dialog } = app.ctx
  await agent.run('extra', { session: 'main', modelName: 'fixture/two' })
  await agent.run('unpriced', { session: 'main', modelName: 'fixture/three' })
  process.env.AICODE_PRICES = '{}'
  assert.equal(sessions.usage('main').costUSD, undefined)
  process.env.AICODE_PRICES = JSON.stringify({
    'fixture/one': { input: 2, output: 8, cached: 1 },
    'fixture/two': { input: 5, output: 3, cached: 2 },
    'fixture/three': { input: -1, output: 1, cached: 1 },
  })
  const summary = sessions.usage('main')
  assert.equal(summary.turns, 3)
  assert.equal(summary.pricedTurns, 2)
  assert.equal(summary.cached, 25)
  assert.equal(summary.input, 150)
  assert.equal(summary.output, 50)
  assert.equal(summary.costUSD, (75 * 2 + 30 * 8 + 15 + 25 * 5 + 10 * 3 + 5 * 2) / 1e6)
  registerSessions(
    app.ctx,
    {
      async select() {
        return undefined
      },
      setDraft() {},
    },
    dir.path,
    (s) => s,
  )
  const report = await dialog.command('/session')
  assert.match(report, /150 输入/)
  assert.match(report, /2\/3/)
  assert.match(report, /0\.000570/)
  process.env.AICODE_PRICES = 'not a price table'
  assert.doesNotMatch(await dialog.command('/session'), /USD/)
})

test('tree selects safe tool boundaries, restores an earlier draft, and labels the branch origin', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'aicode-node-tree-'))
  await using app = managed(await fixture(dir.path))
  const { sessions, dialog } = app.ctx
  const selections: RegExp[] = []
  let draft = ''
  registerSessions(
    app.ctx,
    {
      async select(_title, labels) {
        const pattern = selections.shift()
        if (!pattern) return
        const index = labels.findIndex((label) => pattern.test(label))
        assert.notEqual(index, -1, 'Missing ' + pattern + ' in ' + labels.join(', '))
        assert.doesNotMatch(labels.join(','), /private-|provider-id|Harness:/)
        return index
      },
      setDraft(value) {
        draft = value
      },
    },
    dir.path,
    (s) => s,
  )
  selections.push(/main/, /工具记录/)
  await dialog.command('/tree')
  assert.equal(dialog.name, 'main')
  selections.push(/main/, /工具记录/, /结果后.*read/)
  await dialog.command('/tree')
  assert.equal(sessions.nodes(dialog.name, 1).length, 4)
  assert.match(await dialog.command('/session'), /main #1 .*结果后/)
  assert.equal(draft, '')
  selections.push(/main/, /工具记录/, /调用前.*read.*sample\.ts/)
  await dialog.command('/tree')
  assert.equal(sessions.revision(dialog.name), 0)
  assert.equal(draft, 'inspect')
  assert.equal(sessions.nodes('main', 1).length, 6)
  assert.equal(selections.length, 0)
})

test('tool metadata masks credential-shaped paths and does not persist invalid callback fields', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'aicode-metadata-'))
  const path = 'sk-testfixturetoken1234.ts'
  await writeFile(join(dir.path, path), 'stand-in')
  let called = false
  await using app = managed(
    await createHarness({
      root: dir.path,
      model: {
        async complete() {
          if (called) return { calls: [], content: 'ok' }
          called = true
          return {
            content: '',
            calls: [{ name: 'read', id: '1', arguments: JSON.stringify({ path }) }],
          }
        },
      },
    }),
  )
  const { agent, sessions } = app.ctx
  await agent.run('look', { session: 'main', modelName: 'sk-testfixturetoken1234' })
  assert.equal(sessions.nodes('main', 1)[2], undefined)
  assert.equal(sessions.nodes('main', 1)[1]?.ok, true)
  assert.doesNotMatch(JSON.stringify(sessions.archive('main')), /sk-testfixturetoken1234|stand-in/)
  const malformed = {
    step: 1,
    name: 'run',
    ok: true,
    size: 1,
    promptEnd: 1,
    output: 'private-output',
  }
  await assert.rejects(
    sessions.turn(
      'main',
      'q',
      async () => ({ answer: 'a' }),
      undefined,
      undefined,
      () => ({ operations: [malformed] }),
    ),
  )
  assert.equal(sessions.revision('main'), 1)
  assert.deepEqual(sessions.nodes('main', 2), [])
})

test('tool pages use session-local revision indices, and a stale tool picker cannot fork a reused name', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'aicode-nodes-stale-'))
  await using app = managed(await fixture(dir.path))
  const { dialog, sessions } = app.ctx
  const row = sessions.archive('main')[0]!
  sessions.import(
    'many',
    Array.from({ length: 100 }, () => row),
  )
  assert.deepEqual(
    [...sessions.toolCounts('many', 48, 2)],
    [
      [49, 3],
      [50, 3],
    ],
  )
  assert.throws(() => sessions.toolCounts('many', -1, 1))
  assert.throws(() => sessions.toolCounts('many', 0, 257))
  registerSessions(
    app.ctx,
    {
      async select(title, labels) {
        if (title === '会话树') return 0
        if (title.includes('续写位置'))
          return labels.findIndex((label) => label.includes('工具记录'))
        sessions.rename('main', 'original')
        sessions.import('main', [row])
        return 1
      },
      setDraft() {
        assert.fail('stale draft')
      },
    },
    dir.path,
    (s) => s,
  )
  await assert.rejects(dialog.command('/tree'), /变化/)
  assert.equal(sessions.list().length, 3)
})
