import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { mkdtempDisposable, readFile, rename, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createHarness, type ToolCall } from '../src/index.ts'
import type { HarnessOptions } from '../src/preset.ts'

const temporary = () => mkdtempDisposable(join(tmpdir(), 'aicode-rewrite-'))
const path = 'main.ts'
const call = (name: string, args: object, id = 'reused'): ToolCall => ({
  id,
  name,
  arguments: JSON.stringify(args),
})
const read = call('read', { path })
const rewrite = (text: string, id?: string) =>
  call('edit', { path: './' + path, whole: true, new: text }, id)
const first = 'export const value = 1\n'
const second = 'export const value = 2\n'
const unpaired =
  'interface Events { ready: string; progress: number }\n' +
  'export type Event<K extends keyof Events> = { name: K; data: Events[K] }\n'
const fixPair = 'Fix the generic Event to preserve a distinct member per key in main.ts'
const create = call('write', { path, content: first })

async function fixture(root: string, options: Partial<HarnessOptions> = {}, prompt = 'refine') {
  let script: ToolCall[][] = []
  const app = await createHarness({
    root,
    write: true,
    model: {
      async complete({ messages }) {
        const calls = script.shift()
        return calls ? { content: '', calls } : { content: messages.at(-1)!.content, calls: [] }
      },
    },
    ...options,
  })
  return {
    app,
    async run(...rounds: ToolCall[][]) {
      script = rounds
      return (await app.agent.run(prompt, { session: 'main' })).answer
    },
    [Symbol.asyncDispose]: app.fiber.dispose,
  }
}

test('focus supplies complete named sources once and supports a first-step guarded edit', async () => {
  await using dir = await temporary()
  await writeFile(join(dir.path, path), first)
  await writeFile(join(dir.path, 'types.d.ts'), 'declare const x: number')
  await using f = await fixture(
    dir.path,
    { focus: true },
    '修改 `main.ts` 和 ./types.d.ts。 See main.ts.',
  )
  let prompt = ''
  f.app.on('agent/context', (messages) => {
    prompt ||= messages[1]!.content
  })
  assert.match(await f.run([rewrite(second)]), /^Edited /)
  assert.equal(prompt.split('export const value').length, 2)
  assert.match(prompt, /declare const x/)
  assert.equal(await readFile(join(dir.path, path), 'utf8'), second)
})

test('focus keeps every authorized tool available from the first request', async () => {
  await using dir = await temporary()
  await writeFile(join(dir.path, path), first)
  await writeFile(join(dir.path, 'helper.ts'), second)
  let turn = 0
  await using f = await fixture(dir.path, {
    focus: true,
    learn: false,
    model: {
      async complete({ tools, messages }) {
        assert.deepEqual(tools, f.app.tools.specs())
        assert.doesNotMatch(messages[0]!.content, /attached files remain visible/i)
        if (++turn === 1) {
          assert.match(messages[1]!.content, /export const value = 1/)
          return { content: '', calls: [call('list', {})] }
        }
        if (turn === 2) return { content: '', calls: [call('read', { path: 'helper.ts' })] }
        return { content: messages.at(-1)!.content, calls: [] }
      },
    },
  })
  const run = f.app.agent.run
  assert.match((await run('Update main.ts using the related helper')).answer, /value = 2/)
  await run('Update main.ts and missing.ts')
  await run('Find all call sites')
  assert.equal(turn, 5)
})

test('checked focus keeps complete edit and code schemas through verification and discovery', async () => {
  await using dir = await temporary()
  await writeFile(join(dir.path, path), first)
  const probe = call('code', {
    op: 'probe',
    source: "import {value} from './main'\nconst expected: 2 = value",
  })
  const script = [[rewrite(second)], [probe], [call('list', {})], [read]]
  const app = await createHarness({
    root: dir.path,
    write: true,
    focus: true,
    checkCode: true,
    learn: false,
    model: {
      async complete({ tools, messages }) {
        assert.deepEqual(tools, app.tools.specs())
        if (script.length === 3) assert.match(messages.at(-1)!.content, /No new errors/)
        if (script.length === 2) assert.match(messages.at(-1)!.content, /probe passed/)
        return { content: 'ok', calls: script.shift() ?? [] }
      },
    },
  })
  try {
    await app.agent.run('Update main.ts to export 2')
    assert.equal(await readFile(join(dir.path, path), 'utf8'), second)
  } finally {
    await app.fiber.dispose()
  }
})

test('four attached sources retain the full menu, a fifth is never attached', async () => {
  await using dir = await temporary()
  const paths = [path, 'a.ts', 'b.ts', 'c.ts', 'd.ts']
  for (const [n, file] of paths.entries())
    await writeFile(join(dir.path, file), 'export const item' + n + ' = 0')
  let step = 0
  await using f = await fixture(dir.path, {
    focus: true,
    checkCode: true,
    model: {
      async complete({ messages, tools }) {
        const user = messages[1]!.content
        assert.doesNotMatch(user, /export const item4/)
        if (++step === 1) assert.match(user, /export const item3/)
        if (step === 4) assert.match(user, /export type Event/)
        assert.doesNotMatch(user, /Candidate passes/)
        assert.deepEqual(tools, f.app.tools.specs())
        assert.doesNotMatch(messages[0]!.content, /loses pairing|attached files remain visible/i)
        return { content: 'done', calls: [] }
      },
    },
  })
  await f.app.agent.run('Review the generic per key in main.ts a.ts b.ts c.ts and ./main.ts')
  await f.app.agent.run('Review main.ts a.ts b.ts c.ts d.ts')
  await f.app.agent.run('Review main.ts missing.ts b.ts c.ts d.ts')
  await writeFile(join(dir.path, path), unpaired)
  await f.app.agent.run(fixPair + ' a.ts b.ts c.ts d.ts')
  assert.equal(step, 4)
})

test('named sources stay visible during discovery without suggesting edits', async () => {
  await using dir = await temporary()
  await writeFile(join(dir.path, path), unpaired)
  await writeFile(join(dir.path, 'other.ts'), first)
  const script = [call('list', {}), call('list', {}), call('read', { path: 'other.ts' })]
  let turn = 0
  await using f = await fixture(dir.path, {
    focus: true,
    checkCode: true,
    model: {
      async complete({ messages, tools }) {
        const user = messages[1]!.content
        const note = messages[0]!.content
        assert.match(user, /export type Event/)
        assert.doesNotMatch(user, /Candidate passes/)
        assert.deepEqual(tools, f.app.tools.specs())
        assert.doesNotMatch(note, /candidate/i)
        const next = script[turn++]
        return next ? { content: '', calls: [next] } : { content: 'done', calls: [] }
      },
    },
  })
  await f.app.agent.run(fixPair)
  assert.equal(turn, 4)
})

test('a skipped large source leaves no advice or edit text in the prompt', async () => {
  await using dir = await temporary()
  await writeFile(join(dir.path, path), unpaired + '//' + 'a'.repeat(3800))
  await writeFile(join(dir.path, 'other.ts'), first)
  await using f = await fixture(dir.path, {
    focus: true,
    checkCode: true,
    contextTokens: 6000,
    model: {
      async complete({ messages, tools }) {
        assert.match(messages[1]!.content, /export const value/)
        assert.doesNotMatch(messages[1]!.content, /export type Event|Candidate passes/)
        assert.doesNotMatch(messages[0]!.content, /candidate/i)
        assert.deepEqual(tools, f.app.tools.specs())
        return { content: 'done', calls: [] }
      },
    },
  })
  await f.app.agent.run(fixPair + ' and other.ts')
})

test('a batch of focused writes is visible to the next probe through a changed public entry', async () => {
  await using dir = await temporary()
  await writeFile(join(dir.path, path), first)
  await writeFile(join(dir.path, 'entry.ts'), 'export {}\n')
  const probe = call(
    'code',
    {
      op: 'probe',
      source: "import {value} from './entry'\nconst exact: 2 = value",
    },
    'verify',
  )
  await using f = await fixture(
    dir.path,
    { focus: true, checkCode: true },
    'Update main.ts and expose value in entry.ts',
  )
  const events: boolean[] = []
  f.app.on('code/probe', ({ passed }) => {
    events.push(passed)
  })
  const out = await f.run(
    [
      rewrite(second, 'update'),
      call(
        'edit',
        { path: 'entry.ts', whole: true, new: "export {value} from './main'\n" },
        'expose',
      ),
    ],
    [probe],
  )
  assert.match(out, /probe passed/)
  assert.deepEqual(events, [true])
})

test('focus keeps system instructions independent of task keywords and file contents', async () => {
  await using dir = await temporary()
  const source = '// infer literal types and reject invalid generic parameters\n' + first
  await writeFile(join(dir.path, path), source)
  await writeFile(join(dir.path, 'main.js'), source)
  const notes: string[] = []
  await using f = await fixture(dir.path, {
    focus: true,
    checkCode: true,
    model: {
      async complete({ messages }) {
        notes.push(messages[0]!.content)
        return { content: 'ok', calls: [] }
      },
    },
  })
  for (const prompt of [
    '请修正 main.ts 的类型推断 mySpecialInput',
    'Update main.ts',
    'Fix inference in main.js',
    'Fix inference in main.ts and unknown.ts',
    '修改 main.ts 的泛型约束',
  ])
    await f.app.agent.run(prompt)
  assert.equal(new Set(notes).size, 1)
  assert.doesNotMatch(
    notes[0]!,
    /NoInfer|mySpecialInput|constrain the parameter|literal types and reject/,
  )
})

test('larger checked files support exact edits alongside discovery', async () => {
  await using dir = await temporary()
  await writeFile(join(dir.path, path), first + '//' + 'x'.repeat(2050))
  let turn = 0
  await using f = await fixture(
    dir.path,
    {
      focus: true,
      checkCode: true,
      model: {
        async complete({ tools }) {
          if (!turn++) {
            assert.deepEqual(tools, f.app.tools.specs())
            assert.match(JSON.stringify(tools.find((t) => t.name === 'edit')!.parameters), /old/)
            return { content: '', calls: [call('edit', { path, old: first, new: second })] }
          }
          assert.deepEqual(tools, f.app.tools.specs())
          return { content: 'ok', calls: [] }
        },
      },
    },
    'Update main.ts',
  )
  await f.run()
  assert.equal(turn, 2)
})

test('checked focus keeps full tools for failed edits, verification errors, short budgets and steering', async () => {
  await using dir = await temporary()
  for (const mode of ['denied', 'diagnostic', 'short', 'steer']) {
    await writeFile(join(dir.path, path), first)
    let turn = 0
    const app = await createHarness({
      root: dir.path,
      write: true,
      focus: true,
      checkCode: true,
      learn: false,
      steps: mode === 'short' ? 4 : 9,
      approveFile: async () => mode !== 'denied',
      model: {
        async complete({ tools }) {
          if (++turn === 1)
            return {
              content: '',
              calls: [rewrite(mode === 'diagnostic' ? 'export const value: string = 2' : second)],
            }
          assert.deepEqual(tools, app.tools.specs(), mode)
          if (mode === 'diagnostic' && turn === 2) return { content: '', calls: [rewrite(second)] }
          return { content: 'ok', calls: [] }
        },
      },
    })
    try {
      await app.agent.run('Change main.ts', {
        steer: () => (mode === 'steer' && turn === 1 ? 'inspect other files' : undefined),
      })
    } finally {
      await app.fiber.dispose()
    }
  }
})

test('a failed probe or an empty completion retains every authorized tool', async () => {
  await using dir = await temporary()
  await writeFile(join(dir.path, path), first)
  for (const fail of [true, false]) {
    let turn = 0
    const app = await createHarness({
      root: dir.path,
      write: true,
      focus: true,
      checkCode: true,
      learn: false,
      steps: 6,
      model: {
        async complete({ tools }) {
          if (++turn === 1) return { content: '', calls: [rewrite(fail ? second : first)] }
          if (turn === 2)
            return {
              content: '',
              calls: [
                call('code', {
                  op: 'probe',
                  source: fail ? "const a: number = 'bad'" : 'const a: number = 1',
                  limit: 1,
                }),
              ],
            }
          if (!fail && turn === 3) {
            assert.deepEqual(tools, app.tools.specs())
            return { content: '', calls: [] }
          }
          assert.deepEqual(tools, app.tools.specs())
          return { content: 'ok', calls: [] }
        },
      },
    })
    try {
      await app.agent.run('Check main.ts')
    } finally {
      await app.fiber.dispose()
    }
  }
})

test('focus releases only replaced snapshots and never revives them after a checkpoint', async () => {
  await using dir = await temporary()
  await writeFile(join(dir.path, path), first)
  await writeFile(join(dir.path, 'other.ts'), 'export type Color = "red"')
  await using f = await fixture(dir.path, { focus: true }, 'Change main.ts and other.ts')
  const prompts: string[] = []
  f.app.on('agent/context', (messages) => {
    prompts.push(messages[1]!.content)
  })
  const answer = await f.run(
    [rewrite(second)],
    [call('checkpoint', { note: 'first done' })],
    [rewrite('bad')],
  )
  assert.match(prompts[0]!, /value = 1/)
  assert.doesNotMatch(prompts[1]!, /value = 1/)
  assert.match(prompts[1]!, /type Color/)
  assert.match(prompts[2]!, /Change main.ts and other.ts.*first done/s)
  assert.doesNotMatch(prompts[2]!, /value = 1|type Color/)
  assert.match(answer, /needs version/i)
  assert.equal(await readFile(join(dir.path, path), 'utf8'), second)
})

test('focus never grants a hidden or stale whole-file revision', async () => {
  await using dir = await temporary()
  const file = join(dir.path, path)
  await writeFile(file, first)
  await using f = await fixture(dir.path, { focus: true }, 'Change main.ts')
  const off = f.app.on('agent/context', (messages) => {
    messages[1]!.content = 'Change main.ts'
  })
  assert.match(await f.run([rewrite(second)]), /needs version/i)
  off()
  f.app.on('tool/start', () => writeFileSync(file, 'external change'))
  assert.match(await f.run([rewrite(second)]), /stale version/i)
  assert.equal(await readFile(file, 'utf8'), 'external change')
})

test('a normal full read replaces the preloaded copy without losing edit evidence', async () => {
  await using dir = await temporary()
  await writeFile(join(dir.path, path), first)
  await using f = await fixture(dir.path, { focus: true }, 'Update main.ts')
  const copies: number[] = []
  f.app.on('agent/context', (messages) => {
    copies.push(JSON.stringify(messages).split('export const value = 1').length - 1)
  })
  assert.match(await f.run([read], [rewrite(second)]), /^Edited /)
  assert.deepEqual(copies, [1, 1, 1])
  assert.equal(await readFile(join(dir.path, path), 'utf8'), second)
})

test('optional source data is skipped when only the task and tools fit the window', async () => {
  await using dir = await temporary()
  await writeFile(join(dir.path, path), 'secret marker' + 'a'.repeat(3030))
  await using f = await fixture(
    dir.path,
    { focus: true, contextTokens: 6500 },
    'Review main.ts ' + 'x'.repeat(13000),
  )
  f.app.on('agent/context', (messages) => {
    assert.doesNotMatch(messages[0]!.content, /already been read|ready files/)
  })
  const answer = await f.run()
  assert.match(answer, /Review main.ts/)
  assert.doesNotMatch(answer, /secret marker/)
})

test('a short task can still read extra context, edit and finish without a discovery step', async () => {
  await using dir = await temporary()
  await writeFile(join(dir.path, path), first)
  await using f = await fixture(
    dir.path,
    {
      steps: 3,
      focus: true,
      model: {
        async complete({ tools, messages }) {
          assert.match(messages[1]!.content, /export const value/)
          assert.doesNotMatch(messages[0]!.content, /after one batch/)
          assert.ok(tools.some((t) => t.name === 'read'))
          assert.ok(tools.some((t) => t.name === 'search'))
          return { content: 'checked', calls: [] }
        },
      },
    },
    'Review main.ts',
  )
  await f.run()
})

test('focus is optional and skips attachments, masked, protected, oversized and non-relative paths', async () => {
  await using dir = await temporary()
  await writeFile(join(dir.path, path), 'private body')
  await writeFile(join(dir.path, '.env.ts'), 'private configuration')
  await writeFile(join(dir.path, 'large.ts'), 'private' + 'x'.repeat(4096))
  await using off = await fixture(dir.path)
  assert.doesNotMatch((await off.app.agent.run('read main.ts')).answer, /private/)
  await using f = await fixture(dir.path, { focus: true })
  const run = f.app.agent.run
  assert.doesNotMatch(
    (await run('main.ts', { mask: (s) => s.replace('body', 'masked') })).answer,
    /private/,
  )
  assert.doesNotMatch(
    (await run('main.ts + external', { recoveryPrompt: 'main.ts' })).answer,
    /private/,
  )
  assert.doesNotMatch(
    (await run('large.ts .env.ts ../main.ts D:/main.ts https://example.com/main.ts main.ts.bak'))
      .answer,
    /private/,
  )
  f.app.policy.allows = (tool) => tool.access === 'write'
  assert.doesNotMatch((await run('read main.ts')).answer, /private/)
})

test('repair a visible whole rewrite after compiler feedback without a reread or copied version', async () => {
  await using dir = await temporary()
  const file = join(dir.path, path)
  await writeFile(file, '\uFEFF' + first.replace('\n', '\r\n'))
  await using f = await fixture(dir.path, { checkCode: true, snapshots: true })
  const calls: string[] = []
  f.app.on('tool/start', (call) => {
    calls.push(call.name)
  })
  const result = await f.run([read], [rewrite('export const value = ;\n')], [rewrite(second)])
  assert.match(result, /^Edited .*version [a-f0-9]{16}\nNo new errors/)
  assert.deepEqual(calls, ['read', 'edit', 'edit'])
  assert.equal(await readFile(file, 'utf8'), '\uFEFF' + second.replace('\n', '\r\n'))
  assert.equal(f.app.history.list().length, 2)
  await f.app.history.undo()
  assert.equal(await readFile(file, 'utf8'), '\uFEFFexport const value = ;\r\n')
})

test('a visible create can be revised across steps but never in the same batch or another run', async () => {
  await using dir = await temporary()
  await using f = await fixture(dir.path)
  const status: boolean[] = []
  f.app.on('tool/end', (_, result) => {
    status.push(result.ok)
  })
  assert.match(
    await f.run([create, rewrite('same batch', 'other')], [call('list', {})], [rewrite(second)]),
    /^Edited /,
  )
  assert.deepEqual(status, [true, false, true, true])
  assert.equal(await readFile(join(dir.path, path), 'utf8'), second)
  assert.match(await f.run([rewrite('later run')]), /needs version/i)
  assert.equal(await readFile(join(dir.path, path), 'utf8'), second)
})

test('a checkpoint, truncated receipt or missing replacement body revokes the implicit version', async () => {
  await using dir = await temporary()
  const file = join(dir.path, path)
  await writeFile(file, 'start')
  await using f = await fixture(dir.path)
  assert.match(
    await f.run(
      [read],
      [rewrite(first)],
      [call('checkpoint', { note: 'change saved' })],
      [rewrite('after checkpoint')],
    ),
    /needs version/i,
  )
  const truncate = f.app.on('tools/complete', async (results) => {
    if (results[0]?.content.startsWith('Edited '))
      results[0].content = results[0].content.slice(0, -2)
  })
  assert.match(
    await f.run([read], [rewrite(second)], [rewrite('after truncation')]),
    /needs version/i,
  )
  truncate()
  f.app.on('agent/context', (messages) => {
    for (const message of messages) {
      if (message.role === 'assistant')
        for (const item of message.calls)
          if (item.name === 'edit')
            item.arguments = JSON.stringify({ path, whole: true, new: 'omitted' })
    }
  })
  assert.match(await f.run([read], [rewrite(first)], [rewrite('after omission')]), /needs version/i)
  assert.equal(await readFile(file, 'utf8'), first)
})

test('a visible publication still rejects external content and same-byte replacement before approval', async () => {
  await using dir = await temporary()
  const file = join(dir.path, path)
  let approvals = 0
  await using f = await fixture(dir.path, {
    async approveFile() {
      approvals++
      return true
    },
  })
  let substitute = 'external'
  f.app.on('tools/complete', async (results) => {
    if (results[0]?.ok && results[0].access === 'write') {
      const replacement = join(dir.path, 'other')
      await writeFile(replacement, substitute)
      await rename(replacement, file)
    }
  })
  assert.match(await f.run([create], [rewrite('overwrite')]), /stale/i)
  assert.equal(await readFile(file, 'utf8'), 'external')
  substitute = first
  assert.match(await f.run([read], [rewrite(first)], [rewrite(second)]), /stale/i)
  assert.equal(await readFile(file, 'utf8'), first)
  assert.equal(approvals, 2)
})

test('unapproved, partial and direct SDK operations cannot supply a full publication proof', async () => {
  await using dir = await temporary()
  const file = join(dir.path, path)
  let allow = false
  await using f = await fixture(dir.path, {
    async approveFile() {
      return allow
    },
  })
  await writeFile(file, first)
  const version = /^version (\w+)/.exec(await f.run([read]))?.[1]
  assert.ok(version)
  const denied = call('edit', { path, version, whole: true, new: second })
  const outcomes: string[] = []
  f.app.on('tool/end', (_, result) => {
    outcomes.push(result.content)
  })
  assert.match(await f.run([denied], [rewrite('unapproved')]), /needs version/i)
  assert.match(outcomes[0]!, /denied/)
  allow = true
  assert.match(
    await f.run([read], [call('edit', { path, old: '1', new: '2' })], [rewrite('after partial')]),
    /needs version/i,
  )
  const signal = new AbortController().signal
  const result = await f.app.tools.batch(
    [call('write', { path: 'other.ts', content: first })],
    signal,
  )
  assert.equal(result[0]?.ok, true)
  const [attempt] = await f.app.tools.batch(
    [call('edit', { path: 'other.ts', whole: true, new: second })],
    signal,
  )
  assert.equal(attempt?.ok, false)
  assert.equal(await readFile(file, 'utf8'), second)
})

test('an earlier identical rewrite with the same ID cannot stand in for a clipped later receipt', async () => {
  await using dir = await temporary()
  const file = join(dir.path, path)
  await writeFile(file, 'start')
  await using f = await fixture(dir.path)
  let edits = 0
  f.app.on('tools/complete', async (results) => {
    const result = results[0]
    if (result?.access === 'write' && ++edits === 3) result.content = '[clipped]'
  })
  assert.match(
    await f.run([read], [rewrite(first)], [rewrite(second)], [rewrite(first)], [rewrite('unseen')]),
    /needs version/i,
  )
  assert.equal(await readFile(file, 'utf8'), first)
})

test('single and multiple exact edits return fresh versions without granting implicit whole access', async () => {
  await using dir = await temporary()
  await using f = await fixture(dir.path)
  const file = join(dir.path, path)
  await writeFile(file, first)
  async function edit(args: object) {
    const response = await f.run([call('edit', { path, ...args })])
    const version = /^Edited .*version ([a-f0-9]{16})$/.exec(response)?.[1]
    assert.ok(version, response)
    return version
  }
  const initial = await edit({ old: '1', new: '2' })
  const next = await edit({
    edits: [
      { old: 'value', new: 'result' },
      { old: '2', new: '3' },
    ],
    version: initial,
  })
  assert.notEqual(next, initial)
  assert.match(
    await f.run([call('edit', { path, whole: true, new: second, version: initial })]),
    /stale/i,
  )
  assert.equal(await readFile(file, 'utf8'), 'export const result = 3\n')
  await edit({ whole: true, new: second, version: next })
  assert.equal(await readFile(file, 'utf8'), second)
})

test('read-only permissions still deny whole edits even with a visible complete read', async () => {
  await using dir = await temporary()
  const file = join(dir.path, path)
  await writeFile(file, first)
  await using f = await fixture(dir.path, { write: false })
  assert.match(await f.run([read], [rewrite(second)]), /denied/i)
  assert.equal(await readFile(file, 'utf8'), first)
})

test('a stale explicit version cannot be replaced by an implicit one from a still visible rewrite', async () => {
  await using dir = await temporary()
  await using f = await fixture(dir.path)
  const file = join(dir.path, path)
  await writeFile(file, first)
  const version = /^version (\w+)/.exec(await f.run([read]))?.[1]
  assert.ok(version)
  const stale = call('edit', { path, whole: true, new: 'obsolete', version })
  assert.match(await f.run([read], [rewrite(second)], [stale]), /stale/i)
  assert.equal(await readFile(file, 'utf8'), second)
})
