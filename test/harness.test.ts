import assert from 'node:assert/strict'
import { mkdtemp, mkdtempDisposable, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createHarness, type Model, type ToolCall } from '../src/index.ts'

function call(name: string, args: unknown): ToolCall {
  return { id: name, name, arguments: JSON.stringify(args) }
}

test('coding preset fixes a real file, runs its test, and uses successful evidence on the next task', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'aicode-project-'))
  const path = 'sum.mjs'
  await writeFile(join(root, path), 'export const sum=(a,b)=>a-b\n')
  await writeFile(
    join(root, 'sum.test.mjs'),
    "import {sum} from './sum.mjs';import assert from 'node:assert/strict';assert.equal(sum(3,2),5)",
  )
  let step = 0
  const model: Model = {
    async complete({ messages }) {
      const last = messages.at(-1)?.content ?? ''
      switch (++step) {
        case 1:
          return { content: '', calls: [call('read', { path })] }
        case 2:
          assert.match(last, /a-b/)
          return {
            content: '',
            calls: [
              call('edit', { path, old: 'a-b', new: 'a+b' }),
              call('run', { program: 'node', args: ['--test'] }),
            ],
          }
        case 3:
          assert.match(last, /exit 0/)
          return { content: 'fixed', calls: [] }
        default:
          assert.match(messages[0]?.content ?? '', /node --test/)
          return { content: 'learned', calls: [] }
      }
    },
  }
  const app = await createHarness({ root, model, write: true, exec: true })
  t.after(async () => {
    await app.fiber.dispose()
    await rm(root, { force: true, recursive: true })
  })
  const result = await app.agent.run('Fix sum')
  assert.equal(result.answer, 'fixed')
  assert.equal(await readFile(join(root, path), 'utf8'), 'export const sum=(a,b)=>a+b\n')
  assert.equal((await app.agent.run('What should I run?')).answer, 'learned')
})

test('provider selection fails closed when both keys exist', async () => {
  const { modelFromEnv } = await import('../src/index.ts')
  assert.throws(
    () => modelFromEnv({ DEEPSEEK_API_KEY: 'a', OPENAI_API_KEY: 'b', AICODE_MODEL: 'm' }),
    /AICODE_PROVIDER/,
  )
  assert.throws(
    () => modelFromEnv({ DEEPSEEK_API_KEY: 'a', AICODE_PROVIDER: 'openai', AICODE_MODEL: 'm' }),
    /OPENAI_API_KEY/,
  )
})

test('a fixed verifier guides repairs without granting the model a general run tool', async (t) => {
  await using project = await mkdtempDisposable(join(tmpdir(), 'aicode-check-'))
  const root = project.path
  await writeFile(
    join(root, 'test.mjs'),
    "import {readFileSync} from 'node:fs';if(readFileSync('value','utf8')!=='42') throw Error('expected 42')",
  )
  let round = 0
  const ctx = await createHarness({
    root,
    write: true,
    verify: ['node', 'test.mjs'],
    model: {
      async complete({ tools, messages }) {
        assert.ok(!tools.some((t) => t.name === 'run'))
        const last = messages.at(-1)?.content ?? ''
        switch (++round) {
          case 1:
            return { content: '', calls: [call('write', { path: 'value', content: '41' })] }
          case 2:
            assert.match(last, /expected 42/)
            return { content: '', calls: [call('edit', { path: 'value', old: '41', new: '42' })] }
          case 3:
            assert.match(last, /Verification passed/)
            return { content: 'done', calls: [] }
          case 4:
            return { content: '', calls: [call('edit', { path: 'value', old: '42', new: '41' })] }
          default:
            return { content: 'all good', calls: [] }
        }
      },
    },
  })
  t.after(ctx.fiber.dispose)
  assert.equal((await ctx.agent.run('fix')).answer, 'done')
  await assert.rejects(ctx.agent.run('regression'), /Verification failed/)
})

test('a failed cross-file edit returns exact bounded text for a safe retry without rereading', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'aicode-repair-'))
  const path = 'api.ts'
  const original = "export type Flag = 'on'\n"
  await writeFile(join(dir.path, path), original)
  await writeFile(join(dir.path, 'index.ts'), 'export {}\n')
  let turn = 0
  const app = await createHarness({
    root: dir.path,
    write: true,
    checkCode: true,
    steps: 4,
    model: {
      async complete({ messages }) {
        const last = messages.at(-1)!.content
        switch (++turn) {
          case 1:
            return {
              content: '',
              calls: [
                call('edit', {
                  path,
                  old: 'export type Flag = "on";',
                  new: 'export type Flag = boolean',
                }),
              ],
            }
          case 2: {
            assert.match(last, /not found/i)
            const next = JSON.parse(last.split('Current file: ')[1]!.split('\n')[0]!)
            assert.equal(next.content, original)
            return {
              content: '',
              calls: [
                call('edit', {
                  path,
                  version: next.version,
                  whole: true,
                  new: 'export type Flag = boolean\n',
                }),
                {
                  ...call('edit', {
                    path: 'index.ts',
                    old: 'export {}',
                    new: "export type { Flag } from './api'",
                  }),
                  id: 'index',
                },
              ],
            }
          }
          default:
            return { content: 'done', calls: [] }
        }
      },
    },
  })
  try {
    assert.equal((await app.agent.run('Fix the public flag type')).steps, 3)
    assert.equal(await readFile(join(dir.path, path), 'utf8'), 'export type Flag = boolean\n')
    assert.match(await readFile(join(dir.path, 'index.ts'), 'utf8'), /Flag/)
  } finally {
    await app.fiber.dispose()
  }
})

test('operator-selected workspace guidance is opt-in, scoped, bounded and stable during a session', async () => {
  await using project = await mkdtempDisposable(join(tmpdir(), 'aicode-guidance-'))
  const root = project.path
  const path = join(root, 'AGENTS.md')
  await writeFile(path, 'Use exact integer amounts.')
  const notes: string[] = []
  const model: Model = {
    async complete({ messages }) {
      notes.push(messages[0]!.content)
      return { content: 'ok', calls: [] }
    },
  }
  const plain = await createHarness({ root, model })
  try {
    await plain.agent.run('question')
  } finally {
    await plain.fiber.dispose()
  }
  const app = await createHarness({ root, model, instructions: ['AGENTS.md', './AGENTS.md'] })
  try {
    await writeFile(path, 'new rules')
    await app.agent.run('question')
  } finally {
    await app.fiber.dispose()
  }
  assert.doesNotMatch(notes[0]!, /integer amounts/)
  assert.equal(notes[1]!.split('integer amounts').length, 2)
  assert.doesNotMatch(notes[1]!, /new rules/)
  await assert.rejects(createHarness({ root, model, instructions: ['../AGENTS.md'] }), /Protected/)
  await writeFile(path, 'x'.repeat(20000))
  await assert.rejects(createHarness({ root, model, instructions: ['AGENTS.md'] }), /16 KiB/)
})
