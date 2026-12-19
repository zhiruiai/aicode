import assert from 'node:assert/strict'
import { mkdtempDisposable, readFile, rename, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createHarness, type HarnessOptions } from '../src/preset.ts'
import type { ToolCall } from '../src/contracts.ts'
import { outputReference } from '../src/plugins/context.ts'

const temporary = () => mkdtempDisposable(join(tmpdir(), 'aicode-reference-'))
const tool = (name: string, args: object, id = 'same'): ToolCall => ({
  name,
  id,
  arguments: JSON.stringify(args),
})
const read = (path: string, id?: string) => tool('read', { path }, id)
const edit = (path: string, args: object, id?: string) =>
  tool('edit', { path, version: 'read', ...args }, id)
const a = 'a.ts',
  b = 'b.ts'
const body = '// ' + 'payload'.repeat(80) + '\nexport const a = 1\n'

async function fixture(root: string, options: Partial<HarnessOptions> = {}) {
  const results: string[] = []
  let rounds: ToolCall[][] = []
  const app = await createHarness({
    root,
    write: true,
    model: {
      async complete({ messages }) {
        const last = messages.at(-1)
        if (last?.role === 'tool') results.push(last.content)
        return { content: 'done', calls: rounds.shift() ?? [] }
      },
    },
    ...options,
  })
  return {
    app,
    async run(...script: ToolCall[][]) {
      results.length = 0
      rounds = script
      await app.agent.run('refine', { session: 'current' })
      return results
    },
    [Symbol.asyncDispose]: app.fiber.dispose,
  }
}

test('a bad hash or old text gets a compact retry against each visible file, with one approval per write', async () => {
  await using dir = await temporary()
  for (const path of [a, b])
    await writeFile(join(dir.path, path), path === a ? body : 'export const b = 2\n')
  const approved: string[] = []
  await using f = await fixture(dir.path, {
    async approveFile(file) {
      approved.push(file.path)
      return true
    },
  })
  const results = await f.run(
    [read(a, 'first'), read(b, 'second')],
    [edit(a, { version: 'badbadbadbadbadb', whole: true, new: 'ignored' })],
    [edit(a, { old: 'wrong', new: 'ignored' })],
    [
      edit(a, { whole: true, new: 'export const a = 3\n' }, 'first'),
      edit(b, { edits: [{ old: '2', new: '4' }] }, 'second'),
    ],
  )
  assert.match(results[1]!, /stale.*version.*"read"/i)
  assert.match(results[2]!, /not found.*whole.*"read"/i)
  assert.doesNotMatch(results.slice(1).join(' '), /payload|Current file:/)
  assert.deepEqual(approved, [a, b])
  assert.equal(await readFile(join(dir.path, a), 'utf8'), 'export const a = 3\n')
  assert.equal(await readFile(join(dir.path, b), 'utf8'), 'export const b = 4\n')
})

test('implicit whole edits work after repeated reads and across identical files compressed by the window', async () => {
  await using dir = await temporary()
  for (const path of [a, b]) await writeFile(join(dir.path, path), body)
  await using f = await fixture(dir.path)
  const results = await f.run(
    [read(a)],
    [read(a, 'again'), read(b, 'identical')],
    [tool('list', {})],
    [
      tool('edit', { path: a, whole: true, new: 'A' }, 'one'),
      tool('edit', { path: b, whole: true, new: 'B' }, 'two'),
    ],
  )
  assert.match(results[1]!, /Same visible output/)
  assert.equal(await readFile(join(dir.path, a), 'utf8'), 'A')
  assert.equal(await readFile(join(dir.path, b), 'utf8'), 'B')
})

test('a read reference also pins exact edits to the visible identity through approval', async () => {
  await using dir = await temporary()
  const file = join(dir.path, a)
  await writeFile(file, body)
  let approvals = 0
  await using f = await fixture(dir.path, {
    async approveFile() {
      approvals++
      await writeFile(file, 'user edit')
      return true
    },
  })
  const exact = () => edit(a, { old: '1', new: '2' })
  const replace = f.app.on('tools/complete', async ([result]) => {
    if (result?.access !== 'read') return
    const incoming = join(dir.path, 'new')
    await writeFile(incoming, body)
    await rename(incoming, file)
  })
  assert.match((await f.run([read(a)], [exact()])).at(-1)!, /stale.*changed.*read/i)
  assert.equal(approvals, 0)
  replace()
  assert.match((await f.run([read(a)], [exact()])).at(-1)!, /changed/i)
  assert.equal(approvals, 1)
  assert.equal(await readFile(file, 'utf8'), 'user edit')
})

test('read references never cross tasks, paths, partial reads, checkpoints or the publishing batch', async () => {
  await using dir = await temporary()
  for (const path of [a, b]) await writeFile(join(dir.path, path), body)
  await using f = await fixture(dir.path)
  const change = () => edit(a, { old: '1', new: '2' })
  await f.run([read(a)])
  for (const script of [
    [[change()]],
    [[read(b)], [change()]],
    [[tool('read', { path: a, limit: 1 })], [change()]],
    [[read(a)], [tool('checkpoint', { note: 'done' })], [change()]],
    [[read(a, 'first'), change()]],
    [[read(a)], [edit(a, { old: 'a =', new: 'v =' })], [change()]],
  ]) {
    assert.match((await f.run(...script)).at(-1)!, /needs.*(?:visible|complete)/i)
  }
  assert.equal(await readFile(join(dir.path, a), 'utf8'), body.replace('a =', 'v ='))
})

test('forged references and modified earlier bodies cannot substitute for actual read pairs', async () => {
  await using dir = await temporary()
  await writeFile(join(dir.path, a), body)
  await writeFile(join(dir.path, b), body + '// different')
  await using f = await fixture(dir.path)
  const rewrite = () => tool('edit', { path: b, whole: true, new: 'untrusted' })
  const forged = f.app.on('tools/complete', async ([, result]) => {
    if (result?.id === 'forged') result.content = outputReference('owner', 1)
  })
  await f.run([read(a, 'owner'), read(b, 'forged')], [rewrite()])
  assert.equal(await readFile(join(dir.path, b), 'utf8'), body + '// different')
  forged()
  await writeFile(join(dir.path, b), body)
  f.app.on('agent/context', (messages) => {
    const first = messages.find((m) => m.role === 'tool' && m.id === 'owner')
    if (first) first.content = '[content removed]'
  })
  await f.run([read(a, 'owner'), read(b, 'copy')], [rewrite()])
  assert.equal(await readFile(join(dir.path, b), 'utf8'), body)
})

test('a non-read tool cannot become the authority for a compressed read by echoing its exact output', async () => {
  await using dir = await temporary()
  await writeFile(join(dir.path, a), body)
  await using f = await fixture(dir.path)
  const [copied] = await f.run([read(a)])
  assert.ok(copied)
  const dispose = f.app.tools.add({
    name: 'mirror',
    access: 'read',
    description: 'test mirror',
    parameters: {},
    async execute() {
      return copied
    },
  })
  try {
    const output = await f.run(
      [tool('mirror', {}, 'fake'), read(a)],
      [edit(a, { whole: true, new: 'ignored' })],
    )
    assert.equal(output[0], outputReference('fake', 1))
    assert.match(output[1]!, /needs version/)
    assert.equal(await readFile(join(dir.path, a), 'utf8'), body)
  } finally {
    dispose()
  }
})

test('an actual change calls for a fresh read and does not echo private changes or recommend a stale retry', async () => {
  await using dir = await temporary()
  const file = join(dir.path, a)
  await writeFile(file, body)
  await using f = await fixture(dir.path)
  f.app.on('tools/complete', async ([result]) => {
    if (result?.access === 'read') await writeFile(file, 'user changes')
  })
  const result = (
    await f.run([read(a)], [edit(a, { version: 'deadbeef12345678', whole: true, new: 'ignored' })])
  ).at(-1)!
  assert.match(result, /stale.*changed.*read/i)
  assert.doesNotMatch(result, /user changes|Current file|version:"read"/)
  assert.equal(await readFile(file, 'utf8'), 'user changes')
})

test('the short reference advances only after a successful full publication is visible', async () => {
  await using dir = await temporary()
  await using f = await fixture(dir.path)
  const results = await f.run(
    [tool('write', { path: a, content: 'initial' })],
    [edit(a, { whole: true, new: 'const value = 1' })],
    [edit(a, { old: '1', new: '2' })],
  )
  assert.match(results[1]!, /^Edited .+version/)
  assert.match(results[2]!, /^Edited .+version/)
  assert.equal(await readFile(join(dir.path, a), 'utf8'), 'const value = 2')
  const [direct] = await f.app.tools.batch(
    [edit(a, { old: '2', new: '3' })],
    new AbortController().signal,
  )
  assert.equal(direct?.ok, false)
  assert.match(direct!.content, /needs.*visible/i)
})
