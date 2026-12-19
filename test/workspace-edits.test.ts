import assert from 'node:assert/strict'
import { mkdtempDisposable, readFile, rename, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createHarness, type FileChange, type ToolCall } from '../src/index.ts'
import { workspaceTools } from '../src/plugins/workspace/index.ts'

const temporary = () => mkdtempDisposable(join(tmpdir(), 'aicode-edits-'))
const path = 'app.ts'
const call = (name: string, args: object, id = 'same'): ToolCall => ({
  name,
  id,
  arguments: JSON.stringify(args),
})
const read = call('read', { path: './' + path })
const whole = call('edit', { path, whole: true, new: 'export {}\n' })

test('unsorted edits match one base, show all changed areas and undo as a single write', async () => {
  await using dir = await temporary()
  const file = join(dir.path, path)
  const padding = 'unchanged\r\n'.repeat(160)
  const initial = '\uFEFFfirst\r\n' + padding + 'middle\r\n' + padding + 'last\r\n'
  await writeFile(file, initial)
  const reviews: FileChange[] = []
  const app = await createHarness({
    root: dir.path,
    write: true,
    snapshots: true,
    model: {
      async complete() {
        throw Error('Unexpected model request')
      },
    },
    async approveFile(change) {
      reviews.push(change)
      assert.equal(await readFile(file, 'utf8'), initial)
      return true
    },
  })
  try {
    const edits = [
      { old: 'last', new: '$&' },
      { old: 'first\n', new: 'last\nadded\n' },
      { old: 'middle', new: 'changed' },
    ]
    const signal = new AbortController().signal
    const version = (await app.tools.batch([read], signal))[0]?.content.match(/version (\w+)/)?.[1]
    assert.ok(version)
    const edit = call('edit', { path, version, edits })
    const [result] = await app.tools.batch([edit], signal)
    assert.ok(result?.ok, result?.content)
    assert.equal(
      await readFile(file, 'utf8'),
      '\uFEFFlast\r\nadded\r\n' + padding + 'changed\r\n' + padding + '$&\r\n',
    )
    assert.match((await app.tools.batch([edit], signal))[0]!.content, /stale/i)
    assert.equal(reviews.length, 1)
    const diff = reviews[0]!.diff
    assert.match(diff, /\+added\\r[\s\S]*\+changed\\r[\s\S]*\+\$&\\r/)
    assert.doesNotMatch(diff, /truncated/)
    assert.equal(app.history.list().length, 1)
    await app.history.undo()
    assert.equal(await readFile(file, 'utf8'), initial)
  } finally {
    await app.fiber.dispose()
  }
})

test('mixed line endings match literally and a change during approval invalidates all hunks', async () => {
  await using dir = await temporary()
  const file = join(dir.path, path)
  const initial = 'one\ntwo\none\r\ntwo\r\nend'
  await writeFile(file, initial)
  let race = false
  const tool = workspaceTools(dir.path, undefined, async () => {
    if (race) await writeFile(file, 'user')
    return true
  }).find((tool) => tool.name === 'edit')!
  const args = {
    path,
    edits: [
      { old: 'one\ntwo', new: 'new\npair' },
      { old: 'end', new: '' },
    ],
  }
  const context = { signal: new AbortController().signal }
  await tool.execute(args, context)
  assert.equal(await readFile(file, 'utf8'), 'new\npair\none\r\ntwo\r\n')
  await writeFile(file, initial)
  race = true
  await assert.rejects(tool.execute(args, context), /changed/i)
  assert.equal(await readFile(file, 'utf8'), 'user')
})

test('invalid, ambiguous, sequential and overlapping edits never reach approval', async () => {
  await using dir = await temporary()
  const file = join(dir.path, path)
  const initial = 'abcdef aaa'
  await writeFile(file, initial)
  let approvals = 0
  const app = await createHarness({
    root: dir.path,
    write: true,
    model: {
      async complete() {
        throw Error('Unexpected model request')
      },
    },
    async approveFile() {
      approvals++
      return false
    },
  })
  try {
    const first = { old: 'abc', new: 'created' }
    const options: [object, RegExp][] = [
      [{ edits: [first, { old: 'created', new: 'z' }] }, /2.*not found/i],
      [{ edits: [first, { old: 'aa', new: 'z' }] }, /2.*unique/i],
      [{ edits: [first, { old: 'cd', new: 'z' }] }, /overlap/i],
      [{ edits: [first, first] }, /overlap/i],
      [{ edits: [first], ...first }, /edits/],
      [{ edits: [first], whole: true }, /edits/],
      [{ edits: [] }, /1/],
      [{ edits: Array(33).fill(first) }, /32/],
      [{ edits: [first, { old: 'ef', new: 'ef' }] }, /2.*unchanged/i],
    ]
    const signal = new AbortController().signal
    for (const [args, diagnosis] of options) {
      const [result] = await app.tools.batch([call('edit', { path, ...args })], signal)
      assert.equal(result?.ok, false)
      assert.match(result.content, diagnosis)
    }
    assert.equal(approvals, 0)
    const edits = [first, { old: 'def', new: 'b' }]
    const [denied] = await app.tools.batch([call('edit', { path, edits })], signal)
    assert.match(denied!.content, /denied/i)
    assert.equal(approvals, 1)
    assert.equal(await readFile(file, 'utf8'), initial)
  } finally {
    await app.fiber.dispose()
  }
})

// Use the real context window. Call IDs intentionally repeat across rounds.
async function scripted(root: string, contextTokens?: number) {
  let script: ToolCall[][] = []
  let before = async () => {}
  const app = await createHarness({
    root,
    write: true,
    contextTokens,
    model: {
      async complete({ messages }) {
        const calls = script.shift()
        if (!calls) return { content: messages.at(-1)!.content, calls: [] }
        if (calls.includes(whole)) await before()
        return { content: '', calls }
      },
    },
  })
  return {
    app,
    async run(rounds: ToolCall[][], prior = async () => {}) {
      script = rounds
      before = prior
      return (await app.agent.run('update', { session: 'shared' })).answer
    },
    [Symbol.asyncDispose]: app.fiber.dispose,
  }
}

test('implicit whole replacement needs a complete read in this task and preserves BOM and CRLF', async () => {
  await using dir = await temporary()
  const file = join(dir.path, path)
  const initial = '\uFEFFline one\r\nline two\r\n'
  await writeFile(file, initial)
  await writeFile(join(dir.path, 'other.ts'), initial)
  await using f = await scripted(dir.path)
  await f.run([[read]])
  assert.match(await f.run([[whole]]), /version/i)
  assert.match(await f.run([[call('read', { path: 'other.ts' })], [whole]]), /version/i)
  assert.match(await f.run([[call('read', { path, limit: 1 })], [whole]]), /version/i)
  assert.match(await f.run([[call('read', { path, start: 2 })], [whole]]), /version/i)
  assert.match(
    await f.run([[read], [call('checkpoint', { note: 'progress' })], [whole]]),
    /version/i,
  )
  assert.match(await f.run([[{ ...read, id: 'r' }, whole]]), /version/i)
  const signal = new AbortController().signal
  await f.app.tools.batch([read], signal)
  assert.equal((await f.app.tools.batch([whole], signal))[0]?.ok, false)
  assert.equal(await readFile(file, 'utf8'), initial)
  assert.match(await f.run([[read], [call('list', {})], [whole]]), /Edited/)
  assert.equal(await readFile(file, 'utf8'), '\uFEFFexport {}\r\n')
})

test('stale complete reads and clipped reads at either layer cannot imply a version', async () => {
  await using dir = await temporary()
  const file = join(dir.path, path)
  await using f = await scripted(dir.path)
  await writeFile(file, 'original')
  assert.match(await f.run([[read], [whole]], () => writeFile(file, 'user')), /stale/i)
  assert.equal(await readFile(file, 'utf8'), 'user')
  const copy = join(dir.path, 'copy')
  await writeFile(copy, 'user')
  assert.match(await f.run([[read], [whole]], () => rename(copy, file)), /stale/i)
  assert.equal(await readFile(file, 'utf8'), 'user')
  await writeFile(file, 'a'.repeat(25000))
  assert.match(await f.run([[read], [whole]]), /version/i)
  await using small = await scripted(dir.path, 2600)
  const original = 'b'.repeat(12000)
  await writeFile(file, original)
  assert.match(await small.run([[read], [whole]]), /version/i)
  assert.equal(await readFile(file, 'utf8'), original)
})
