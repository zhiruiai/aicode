import assert from 'node:assert/strict'
import { mkdir, mkdtempDisposable, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import type { Model } from '../src/contracts.ts'
import { createHarness } from '../src/preset.ts'
import { errorText } from '../src/shared.ts'

const temporary = () => mkdtempDisposable(join(tmpdir(), 'aicode-contract-'))
const call = (name: string, args: object) => ({
  content: '',
  calls: [{ name, id: '1', arguments: JSON.stringify(args) }],
})
const done = { content: 'done', calls: [] }
async function setup(root: string, complete: Model['complete'], contracts = ['accept.ts']) {
  const ctx = await createHarness({ root, write: true, model: { complete }, contracts })
  return { ctx, [Symbol.asyncDispose]: ctx.fiber.dispose }
}

test('a pre-existing type assertion blocks a false final answer without any edits', async () => {
  await using dir = await temporary()
  await writeFile(join(dir.path, 'api.ts'), 'export type Result = false')
  await writeFile(
    join(dir.path, 'accept.ts'),
    `import type { Result } from './api.js'
type Assert<T extends true> = T
export type Case = Assert<Result>`,
  )
  await using app = await setup(dir.path, async ({ messages, onText }) => {
    assert.doesNotMatch(messages[0]!.content, /Assert<Result>/)
    assert.equal(messages[1]!.role, 'user')
    assert.match(messages[1]!.content, /accept\.ts:3:\d+ TS2344.*Assert<Result>/)
    onText('success')
    return done
  })
  const chunks: string[] = []
  app.ctx.on('agent/event', (e) => {
    if (e.type === 'text') chunks.push(e.text)
  })
  await assert.rejects(app.ctx.agent.run('implement', { session: 'bad' }), /TS2344/)
  assert.deepEqual(app.ctx.sessions.history('bad'), [])
  assert.deepEqual(chunks, [])
})

test('contract imports distinguish missing local code from external packages and recheck after repairs', async () => {
  await using dir = await temporary()
  await mkdir(join(dir.path, 'cases'))
  const source = `import type { API } from '../api.js'
import type { External } from 'not-installed'
export const check: API = 42
throw Error('contract code must never run')`
  await writeFile(join(dir.path, 'cases', 'accept.ts'), source)
  let i = 0
  await using app = await setup(
    dir.path,
    async ({ messages }) => {
      const last = messages.at(-1)!.content
      switch (i++) {
        case 0:
          assert.match(messages[1]!.content, /TS2307.*api\.js/)
          assert.doesNotMatch(messages[1]!.content, /not-installed/)
          return call('edit', { path: '.\\cases\\accept.ts', whole: true, new: 'export {}' })
        case 1:
          assert.match(last, /contract is read-only/)
          return call('write', { path: 'api.ts', content: 'export type API = string' })
        case 2:
          assert.match(last, /accept\.ts:3:\d+ TS2322.*check: API = 42/)
          return call('read', { path: 'api.ts' })
        case 3:
          return call('edit', { path: 'api.ts', old: 'string', new: 'number' })
        default:
          assert.match(last, /contracts passed/)
          return done
      }
    },
    ['cases/accept.ts'],
  )
  assert.equal((await app.ctx.agent.run('implement')).steps, 5)
  assert.equal(await readFile(join(dir.path, 'cases', 'accept.ts'), 'utf8'), source)
})

test('contracts catch negative assertions and retain ordinary new-error checks', async () => {
  await using dir = await temporary()
  await writeFile(
    join(dir.path, 'accept.ts'),
    '// @ts-expect-error invalid assignment\nexport const bad:number = "no"',
  )
  await writeFile(
    join(dir.path, 'second.ts'),
    '// @ts-expect-error should be reported\nexport const good:number = 1',
  )
  await using broken = await setup(dir.path, async () => done, ['accept.ts', 'second.ts'])
  await assert.rejects(broken.ctx.agent.run('check'), /second\.ts:1:1 TS2578/)
  let first = true
  await using verified = await setup(dir.path, async () => {
    if (!first) return done
    first = false
    return call('write', { path: 'bad.ts', content: 'const bad = ;' })
  })
  await assert.rejects(verified.ctx.agent.run('check'), /bad\.ts.*TS1/)
})

test('the original contract text is pinned across prompts and checked after tools', async () => {
  await using dir = await temporary()
  const file = join(dir.path, 'accept.ts')
  await writeFile(file, 'export {}')
  let calls = 0
  await using app = await setup(dir.path, async () => {
    calls++
    await writeFile(file, 'export const replaced = true')
    return call('list', {})
  })
  const tampered = (error: unknown) => /contract changed/.test(errorText(error))
  await assert.rejects(app.ctx.agent.run('inspect'), tampered)
  await assert.rejects(app.ctx.agent.run('again'), tampered)
  assert.equal(calls, 1)
})

test('prioritizes nested contracts and their direct imports in a full bounded project', async () => {
  await using dir = await temporary()
  await Promise.all(
    Array.from({ length: 256 }, (_, i) => writeFile(join(dir.path, `a${i}.ts`), 'export {}')),
  )
  await mkdir(join(dir.path, 'nested'))
  await writeFile(join(dir.path, 'nested', 'api.ts'), 'export const value = 42')
  await writeFile(
    join(dir.path, 'nested', 'accept.ts'),
    "import {value} from './api.js'\nexport const expected: number = value",
  )
  await using app = await setup(dir.path, async () => done, ['nested/accept.ts'])
  const cancel = new AbortController()
  const aborted = app.ctx.agent.run('aborted', { signal: cancel.signal })
  const concurrent = app.ctx.agent.run('valid', { session: 'other' })
  cancel.abort()
  await assert.rejects(aborted, { name: 'AbortError' })
  assert.equal((await concurrent).answer, 'done')
})

test('rejects non-source, declaration, missing and out-of-workspace contract paths at boot', async () => {
  await using dir = await temporary()
  for (const path of [
    'other.js',
    'types.d.ts',
    'missing.ts',
    '../escape.ts',
    join(dir.path, 'absolute.ts'),
  ])
    await assert.rejects(setup(dir.path, async () => done, [path]))
})

test('successful model probes cannot replace a failing contract, and failed probes do not block valid work', async () => {
  await using dir = await temporary()
  const good = 'export const result: number = 1'
  const bad = 'export const result: number = "invalid"'
  for (const valid of [false, true]) {
    await writeFile(join(dir.path, 'accept.ts'), valid ? good : bad)
    let count = 0
    await using app = await setup(dir.path, async ({ messages }) => {
      if (!count++) return call('code', { op: 'probe', source: valid ? bad : good })
      assert.match(messages.at(-1)!.content, valid ? /TS2322/ : /probe passed/)
      return done
    })
    const task = app.ctx.agent.run('test')
    if (valid) assert.equal((await task).answer, 'done')
    else await assert.rejects(task, /accept\.ts.*TS2322/)
  }
})
