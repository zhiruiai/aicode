import assert from 'node:assert/strict'
import { mkdir, mkdtempDisposable, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createHarness } from '../src/index.ts'

const temporary = () => mkdtempDisposable(join(tmpdir(), 'aicode-key-'))
const old = '{ op: P; value: Params[P] }'
const replacement = 'P extends unknown ? ' + old + ' : never'
const api =
  "import type {Params} from './params'\nexport type Command<P extends keyof Params = keyof Params> = " +
  old
const listeners =
  "import type {Params} from './params'\nimport type {Command as Arg} from './api'\nexport type Actions = { [K in keyof Params]?: (arg: Arg) => void }"
const prompt =
  'Fix the generic Command in api.ts and actions.ts. Preserve a distinct member per key. Keep params.ts and callers.ts unchanged.'
async function setup(root: string) {
  await writeFile(join(root, 'api.ts'), api)
  await writeFile(
    join(root, 'params.ts'),
    'export interface Params { add: number; remove: string; clear: undefined }',
  )
  await writeFile(join(root, 'actions.ts'), listeners)
  await writeFile(
    join(root, 'callers.ts'),
    "import type {Actions} from './actions'\nexport declare const actions: Actions",
  )
}
const edit = (path: string, old: string, value: string) => ({
  id: path,
  name: 'edit',
  arguments: JSON.stringify({ path, old, new: value }),
})
const action = edit('actions.ts', ']?: (arg: Arg)', ']: (arg: Arg<K>)')

test('checked focus waits for an edit before offering a compiler-tested hunk', async () => {
  await using dir = await temporary()
  await setup(dir.path)
  const seen: string[] = []
  const app = await createHarness({
    root: dir.path,
    write: true,
    focus: true,
    checkCode: true,
    model: {
      async complete({ messages, tools }) {
        const user = messages[1]!.content
        assert.doesNotMatch(messages[0]!.content, /Command|Params\[P\]|api\.ts/)
        seen.push(user)
        if (seen.length === 1) {
          assert.doesNotMatch(user, /Candidate .*memory/)
          assert.ok(!user.includes(replacement))
          assert.ok(tools.some((t) => t.name === 'edit'))
          return { content: '', calls: [action] }
        }
        if (seen.length === 2) assert.ok(messages.at(-1)!.content.includes(replacement))
        return { content: 'done', calls: [] }
      },
    },
  })
  await using _close = { [Symbol.asyncDispose]: app.fiber.dispose }
  await app.agent.run(prompt)
  assert.doesNotMatch(seen[1]!, /Candidate .*memory/)
  assert.equal(await readFile(join(dir.path, 'api.ts'), 'utf8'), api)
  await app.agent.run(prompt, { mask: (t) => t.replaceAll('Params[P]', 'hidden') })
  await app.agent.run('Check api.ts formatting')
  await app.agent.run('Fix a distinct generic per key in actions.ts only.')
  for (const user of seen.slice(2)) assert.doesNotMatch(user, /Candidate .*memory/)
})

test('editing a callback suggests the actual defining file and rechecks its replacement', async () => {
  await using dir = await temporary()
  await setup(dir.path)
  const app = await createHarness({
    root: dir.path,
    write: true,
    checkCode: true,
    model: {
      async complete() {
        throw Error('offline')
      },
    },
  })
  await using _close = { [Symbol.asyncDispose]: app.fiber.dispose }
  const signal = new AbortController().signal
  const [result] = await app.tools.batch([action], signal)
  assert.match(result!.content, /Arg<"add" \| "remove"> is wider/)
  assert.match(result!.content, /Candidate .*memory/)
  assert.ok(result!.content.includes(JSON.stringify({ path: 'api.ts', old, new: replacement })))
  assert.equal(await readFile(join(dir.path, 'api.ts'), 'utf8'), api)
  const [fixed] = await app.tools.batch([edit('api.ts', old, replacement)], signal)
  assert.doesNotMatch(fixed!.content, /wider than|Candidate passes/)
  assert.equal(app.bail('agent/block', signal), undefined)
})

test('a patch cannot silently break a consumer of its dependency', async () => {
  await using dir = await temporary()
  await setup(dir.path)
  await writeFile(
    join(dir.path, 'other.ts'),
    "import type { Command } from './api'\ndeclare const op:'add'|'remove'\nexport const saved:Command={op,value:1}",
  )
  const app = await createHarness({
    root: dir.path,
    write: true,
    checkCode: true,
    model: {
      async complete() {
        throw Error('offline')
      },
    },
  })
  await using _close = { [Symbol.asyncDispose]: app.fiber.dispose }
  const [result] = await app.tools.batch([action], new AbortController().signal)
  assert.match(result!.content, /wider than/)
  assert.doesNotMatch(result!.content, /Candidate passes/)
})

test('unchanged consumers keep diagnostic positions and their real import resolution', async () => {
  await using dir = await temporary()
  await setup(dir.path)
  const app = await createHarness({
    root: dir.path,
    write: true,
    checkCode: true,
    model: {
      async complete() {
        throw Error('offline')
      },
    },
  })
  await using _close = { [Symbol.asyncDispose]: app.fiber.dispose }
  await mkdir(join(dir.path, 'probe'))
  await writeFile(join(dir.path, 'probe/index.ts'), 'export const enabled = true')
  const invalid = "{op:'add',value:'bad'} extends Command ? true : false"
  for (const assertions of [
    'type A=Assert<Command<never> extends never ? true : false>\ntype B=Assert<' + invalid + '>',
    "type C=Assert<'enabled' extends keyof typeof import('./probe') ? " + invalid + ' : true>',
  ]) {
    await writeFile(join(dir.path, 'actions.ts'), listeners)
    await writeFile(
      join(dir.path, 'other.ts'),
      "import type {Command} from './api'\ntype Assert<T extends true> = T\n" + assertions,
    )
    const [result] = await app.tools.batch([action], new AbortController().signal)
    assert.match(result!.content, /wider than/)
    assert.doesNotMatch(result!.content, /Candidate passes/, assertions)
  }
})

test('post-edit candidate text respects redaction and tool visibility', async () => {
  for (const hidden of [undefined, 'Params[P]', 'remove']) {
    await using dir = await temporary()
    await setup(dir.path)
    let step = 0
    const app = await createHarness({
      root: dir.path,
      write: true,
      checkCode: true,
      model: {
        async complete({ messages }) {
          if (!step++) return { content: '', calls: [action] }
          const review = messages.at(-1)!.content
          assert.doesNotMatch(review, /Candidate passes|Params\[P\]/)
          if (hidden !== 'Params[P]') assert.doesNotMatch(review, /wider than|remove|api\.ts/)
          return { content: 'done', calls: [] }
        },
      },
    })
    await using _close = { [Symbol.asyncDispose]: app.fiber.dispose }
    if (!hidden) app.policy.allows = (tool) => tool.access === 'write'
    await app.agent.run('fix the callback', {
      mask: hidden ? (text) => text.replaceAll(hidden, 'hidden') : undefined,
    })
  }
})

test('duplicate or annotated bodies never produce a speculative edit', async () => {
  await using dir = await temporary()
  await setup(dir.path)
  const app = await createHarness({
    root: dir.path,
    write: true,
    checkCode: true,
    model: {
      async complete() {
        throw Error('offline')
      },
    },
  })
  await using _close = { [Symbol.asyncDispose]: app.fiber.dispose }
  for (const source of [api + '\n// ' + old, api.replace('value:', '/* private */ value:')]) {
    await writeFile(join(dir.path, 'api.ts'), source)
    await writeFile(join(dir.path, 'actions.ts'), listeners)
    const [result] = await app.tools.batch([action], new AbortController().signal)
    assert.match(result!.content, /wider than/)
    assert.doesNotMatch(result!.content, /Candidate passes|private/)
  }
})
