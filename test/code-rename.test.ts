import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { mkdtempDisposable, readFile, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createHarness, type HarnessOptions } from '../src/preset.ts'

const source = '\uFEFFexport const 合计 = 1\r\nexport const data = { 合计 }\r\n'
const consumer = "import { 合计 } from './a.js'\nconst price = 合计\nconst text = '合计' // 合计\n"
const args = { path: 'a.ts', line: 1, column: 15, query: '总额' }
async function fixture(options: Partial<HarnessOptions> = {}, extra: Record<string, string> = {}) {
  const dir = await mkdtempDisposable(join(tmpdir(), 'aicode-rename-'))
  const root = dir.path
  const write = (name: string, text: string) => writeFile(join(root, name), text)
  const read = (name: string) => readFile(join(root, name), 'utf8')
  for (const [name, text] of Object.entries({ 'a.ts': source, 'b.ts': consumer, ...extra }))
    await write(name, text)
  const app = await createHarness({
    model: {
      async complete() {
        throw Error('unexpected model request')
      },
    },
    root,
    code: true,
    write: true,
    snapshots: true,
    learn: false,
    ...options,
  })
  const controller = new AbortController()
  const signal = controller.signal
  async function run(name: string, values: object) {
    const [outcome] = await app.tools.batch(
      [{ id: crypto.randomUUID(), name, arguments: JSON.stringify(values) }],
      signal,
    )
    assert.ok(outcome)
    return outcome
  }
  const preview = (patch = {}) => run('code', { op: 'rename', ...args, ...patch })
  return {
    app,
    root,
    read,
    write,
    run,
    preview,
    controller,
    async version() {
      const result = await preview()
      assert(result.ok, result.content)
      const version = /^version ([a-f0-9]{16})\b/.exec(result.content)?.[1]
      assert.ok(version, result.content)
      return version
    },
    async [Symbol.asyncDispose]() {
      await app.fiber.dispose()
      await dir[Symbol.asyncDispose]()
    },
  }
}

test('read-only code preview identifies semantic edits and never grants write access', async () => {
  await using f = await fixture({ write: false }, { 'other.ts': 'export const 合计 = 0' })
  const result = await f.preview()
  assert(result.ok, result.content)
  assert.match(result.content, /a\.ts.*b\.ts/s)
  assert.doesNotMatch(result.content, /other\.ts/)
  assert(!f.app.tools.specs().some((t) => t.name === 'rename'))
  assert.equal(f.app.get('workspaceEdits'), undefined)
  const denied = await f.run('rename', { ...args, version: await f.version() })
  assert(!denied.ok)
  assert.equal(await f.read('a.ts'), source)
})

test('semantic rename approves all files before writing, preserves shorthand, formatting and unrelated text, then verifies and journals', async () => {
  const reviews: string[] = []
  await using f = await fixture({
    checkCode: true,
    approveFile: async (change) => {
      assert.equal(change.kind, 'edit')
      assert.match(change.diff, /总额/)
      assert.equal(await f.read('a.ts'), source)
      reviews.push(change.path)
      return true
    },
  })
  let diagnostics: readonly string[] | undefined
  f.app.on('code/check', (errors) => {
    diagnostics = errors
  })
  const result = await f.run('rename', { ...args, version: await f.version() })
  assert(result.ok, result.content)
  assert.deepEqual(reviews, ['a.ts', 'b.ts'])
  assert.equal(
    await f.read('a.ts'),
    '\uFEFFexport const 总额 = 1\r\nexport const data = { 合计: 总额 }\r\n',
  )
  assert.equal(
    await f.read('b.ts'),
    "import { 总额 } from './a.js'\nconst price = 总额\nconst text = '合计' // 合计\n",
  )
  assert.deepEqual(diagnostics, [])
  assert.match(result.content, /No new errors/)
  assert.equal(f.app.history.list().length, 2)
  await f.app.history.undo()
  await f.app.history.undo()
  assert.equal(await f.read('a.ts'), source)
  assert.equal(await f.read('b.ts'), consumer)
})

test('conflicts, silent lexical capture and invalid names fail before file approval', async () => {
  await using f = await fixture(
    { approveFile: async () => assert.fail('must not approve') },
    {
      'b.ts':
        "import { 合计 } from './a.js'\nconst 重复 = 4\nexport function run(隐藏:number){return 合计+隐藏}",
    },
  )
  for (const query of ['重复', '隐藏', 'for', 'not a symbol', '合计', 'x\n;']) {
    const result = await f.preview({ query })
    assert(!result.ok, query + ' ' + result.content)
  }
  assert.equal(await f.read('a.ts'), source)
  assert.deepEqual(f.app.history.list(), [])
})

test('the language service keeps explicit aliases and public barrel names visible in the plan', async () => {
  await using f = await fixture(
    {},
    {
      'barrel.ts': "export { 合计 } from './a.js'",
      'alias.ts': "import { 合计 as item } from './a.js'; export const price = item",
      'indirect.ts': "import { 合计 } from './barrel.js'; export const price = 合计",
    },
  )
  const result = await f.run('rename', { ...args, version: await f.version() })
  assert(result.ok, result.content)
  assert.match(result.content, /re-export.*barrel\.ts/i)
  assert.equal(await f.read('barrel.ts'), "export { 总额 as 合计 } from './a.js'")
  assert.equal(
    await f.read('alias.ts'),
    "import { 总额 as item } from './a.js'; export const price = item",
  )
  assert.equal(
    await f.read('indirect.ts'),
    "import { 合计 } from './barrel.js'; export const price = 合计",
  )
})

test('a later denial or cancellation leaves every original and snapshot untouched', async () => {
  for (const cancel of [false, true]) {
    const approved: string[] = []
    await using f = await fixture({
      approveFile: async ({ path }): Promise<boolean> => {
        approved.push(path)
        if (path === 'a.ts') return true
        if (cancel) f.controller.abort(Error('stop reviewing'))
        return cancel
      },
    })
    const result = f.run('rename', { ...args, version: await f.version() })
    if (cancel) await assert.rejects(result, /stop reviewing/)
    else assert.match((await result).content, /denied/)
    assert.deepEqual(approved, ['a.ts', 'b.ts'])
    assert.equal(await f.read('a.ts'), source)
    assert.equal(await f.read('b.ts'), consumer)
    assert.deepEqual(f.app.history.list(), [])
  }
})

test('a preview binds the requested name and all source versions, including new consumers added during review', async () => {
  let reviews = 0
  await using f = await fixture({
    approveFile: async ({ path }): Promise<boolean> => {
      reviews++
      if (path === 'b.ts') await f.write('another.ts', consumer)
      return true
    },
  })
  const version = await f.version()
  assert.match((await f.run('rename', { ...args, query: 'other', version })).content, /stale/i)
  await f.write('b.ts', consumer + '// concurrent update\n')
  assert.match((await f.run('rename', { ...args, version })).content, /stale/i)
  assert.equal(reviews, 0)
  assert.match((await f.run('rename', { ...args, version: await f.version() })).content, /stale/i)
  assert.equal(reviews, 2)
  assert.equal(await f.read('a.ts'), source)
  assert.deepEqual(f.app.history.list(), [])
})

test('changing a reviewed file blocks all publication', async () => {
  await using f = await fixture({
    approveFile: async ({ path }): Promise<boolean> => {
      if (path === 'b.ts') await f.write('a.ts', '// external change')
      return true
    },
  })
  const result = await f.run('rename', { ...args, version: await f.version() })
  assert(!result.ok)
  assert.match(result.content, /changed during edit/)
  assert.equal(await f.read('a.ts'), '// external change')
  assert.equal(await f.read('b.ts'), consumer)
  assert.deepEqual(f.app.history.list(), [])
})

test('a race after publication reports the files to undo and never overwrites the conflicting file', async () => {
  await using f = await fixture({ checkCode: true })
  const journal = f.app.history
  const begin = journal.begin
  const external = consumer + '// concurrent change'
  journal.begin = (change) => {
    const finish = begin(change)
    return (status) => {
      finish(status)
      if (change.path === 'a.ts' && status === 'applied')
        writeFileSync(join(change.root, 'b.ts'), external)
    }
  }
  const changed: string[] = []
  f.app.on('code/renamed', (paths) => {
    changed.push(...paths)
  })
  const result = await f.run('rename', { ...args, version: await f.version() })
  assert(!result.ok, result.content)
  assert.match(result.content, /Partial rename.*a\.ts.*b\.ts.*undo/)
  assert.match(result.content, /Fix new TypeScript errors.*b\.ts:1:\d+ TS2305/s)
  assert.deepEqual(changed, ['a.ts'])
  assert.equal(journal.list().length, 1)
  await journal.undo()
  assert.equal(await f.read('a.ts'), source)
  assert.equal(await f.read('b.ts'), external)
})

test('a read-only contract in the reference set blocks the rename', async () => {
  await using f = await fixture({ contracts: ['b.ts'] })
  const preview = await f.preview()
  assert(!preview.ok)
  assert.match(preview.content, /contract is read-only.*b\.ts/)
  const apply = await f.run('rename', { ...args, version: '0'.repeat(16) })
  assert(!apply.ok)
  assert.deepEqual(f.app.history.list(), [])
})

test('partial projects offer a bounded preview without an applicable version', async () => {
  await using f = await fixture({}, { 'too-big.ts': ' '.repeat(1024 * 1024 + 1) })
  const result = await f.preview()
  assert(result.ok, result.content)
  assert.match(result.content, /partial index; cannot apply/)
  assert.doesNotMatch(result.content, /version [a-f0-9]{16}/)
  const apply = await f.run('rename', { ...args, version: '0'.repeat(16) })
  assert(!apply.ok)
  assert.match(apply.content, /partial TypeScript index/)
  assert.deepEqual(f.app.history.list(), [])
})

test('a linked source tree invalidates an existing preview without following links', async () => {
  await using external = await mkdtempDisposable(join(tmpdir(), 'aicode-rename-link-'))
  await using f = await fixture()
  await writeFile(join(external.path, 'hidden.ts'), consumer)
  await symlink(external.path, join(f.root, 'dist'), 'junction')
  await symlink(external.path, join(f.root, 'node_modules'), 'junction')
  const version = await f.version()
  await symlink(external.path, join(f.root, 'src'), 'junction')
  const result = await f.preview()
  assert.match(result.content, /partial index; cannot apply/)
  assert.doesNotMatch(result.content, /hidden\.ts/)
  const apply = await f.run('rename', { ...args, version })
  assert(!apply.ok)
  assert.equal(await f.read('a.ts'), source)
  assert.deepEqual(f.app.history.list(), [])
})

test('star re-export conflicts in unchanged dependents prevent a rename', async () => {
  await using f = await fixture(
    {},
    {
      'other.ts': 'export const 总额 = 1',
      'middle.ts': "export * from './a.js'",
      'barrel.ts': "export * from './middle.js'; export * from './other.js'",
    },
  )
  const preview = await f.preview()
  assert(!preview.ok, preview.content)
  assert.match(preview.content, /barrel\.ts.*TS2308/)
})

test('an interrupted snapshot acknowledgement reports already published files and can be recovered', async () => {
  await using f = await fixture({ checkCode: true })
  f.app.db.exec(`CREATE TEMP TRIGGER interrupt BEFORE UPDATE OF status ON snapshots
    WHEN NEW.status='applied' BEGIN SELECT RAISE(ABORT,'lost acknowledgement'); END;`)
  const changed: string[] = []
  f.app.on('code/renamed', (paths) => {
    changed.push(...paths)
  })
  const result = await f.run('rename', { ...args, version: await f.version() })
  assert(!result.ok)
  assert.equal(f.app.history.list()[0]?.status, 'pending')
  assert.match(await f.read('a.ts'), /const 总额/)
  assert.deepEqual(changed, ['a.ts'])
  assert.match(result.content, /Partial rename.*a\.ts.*--recover/)
  assert.match(result.content, /b\.ts:1:\d+ TS2305/)
  f.app.db.exec('DROP TRIGGER interrupt')
  await f.app.history.recover()
  await f.app.history.undo()
  assert.equal(await f.read('a.ts'), source)
  assert.equal(await f.read('b.ts'), consumer)
})
