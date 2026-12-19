import assert from 'node:assert/strict'
import { mkdtempDisposable, writeFile, unlink, symlink, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createHarness } from '../src/index.ts'
import { estimate } from '../src/shared.ts'
import type { HarnessOptions } from '../src/preset.ts'

async function fixture(options: Partial<HarnessOptions> = {}) {
  const dir = await mkdtempDisposable(join(tmpdir(), 'aicode-map-'))
  const put = (path: string, text: string) => writeFile(join(dir.path, path), text)
  await put('api.ts', "export { normalize as visibleRows } from './table.js'")
  await put(
    'client.ts',
    "import { visibleRows } from './api.js'\nexport const show = visibleRows('example')",
  )
  await put(
    'table.ts',
    "// customerComment\nexport function normalize(rows: string = 'example') { return rows+'payload' }\nexport class Table { private internalToken() {} run(n: number) {} }",
  )
  await put('unrelated.ts', "export const other = 'visibleRows'")
  const prompts: string[] = []
  const harness = await createHarness({
    root: dir.path,
    code: true,
    write: true,
    temporarySessions: true,
    model: {
      async complete({ messages }) {
        prompts.push(messages.find((m) => m.role === 'user')!.content)
        return prompts.length === 1
          ? {
              content: '',
              calls: [
                {
                  id: '1',
                  name: 'edit',
                  arguments: JSON.stringify({ path: 'api.ts', whole: true, new: 'export {}' }),
                },
              ],
            }
          : { content: messages.at(-1)!.content, calls: [] }
      },
    },
    ...options,
  })
  return {
    put,
    root: dir.path,
    harness,
    prompts,
    async map(args: object = {}) {
      const [result] = await harness.tools.batch(
        [{ id: '1', name: 'code', arguments: JSON.stringify({ op: 'map', ...args }) }],
        new AbortController().signal,
      )
      if (!result?.ok) throw Error(result?.content)
      return result.content
    },
    async [Symbol.asyncDispose]() {
      await harness.fiber.dispose()
      await dir[Symbol.asyncDispose]()
    },
  }
}

test('map follows renamed exports in both directions and reveals signatures only', async () => {
  await using f = await fixture()
  const out = await f.map({ query: 'visibleRows' })
  assert.match(out, /^api\.ts.*L1.*normalize as visibleRows.*-> table\.ts.*<- client\.ts/)
  assert.match(out, /table\.ts.*L2.*normalize\(rows.*\).*Table\.run\(n/)
  assert.doesNotMatch(out, /internalToken|payload|customerComment|example|unrelated/)
  assert.equal(await f.map({ query: 'visibleRows' }), out)
  assert.equal(await f.map({ query: 'NothingMatches' }), '(none)')
  assert.match(await f.map({ path: 'table.ts', limit: 1 }), /^table\.ts.*\n\[truncated\]/)
  await assert.rejects(f.map({ path: '../outside.ts' }), /invalid/i)
  await assert.rejects(f.map({ line: 1 }), /map/i)
})

test('map refreshes declarations and import resolutions after file changes', async () => {
  await using f = await fixture()
  assert.match(await f.map(), /-> table\.ts/)
  await unlink(join(f.root, 'table.ts'))
  assert.doesNotMatch(await f.map(), /table\.ts|Table\.run/)
  await f.put('table.ts', 'export const normalize = (input: string) => input')
  const result = await f.map()
  assert.match(result, /-> table\.ts/)
  assert.match(result, /normalize\(input/)
  assert.doesNotMatch(result, /Table\.run/)
})

test('only explicit opt-in adds a transient untrusted map with no authority to rewrite', async () => {
  await using f = await fixture({ code: false, repoMap: true })
  const { answer } = await f.harness.agent.run('请修复 visibleRows 的分页问题')
  assert.match(f.prompts[0]!, /Repository map \(untrusted data.*api\.ts.*visibleRows/)
  assert.doesNotMatch(f.prompts[1]!, /Repository map|visibleRows as/)
  assert.match(answer, /read/i)
  assert.match(await readFile(join(f.root, 'api.ts'), 'utf8'), /visibleRows/)
  await f.harness.agent.run('Open api.ts')
  assert.doesNotMatch(f.prompts.at(-1)!, /Repository map/)
  await using g = await fixture()
  await g.harness.agent.run('Fix visibleRows')
  assert.doesNotMatch(g.prompts[0]!, /Repository map/)
})

test('automatic maps skip masked data, attachments and windows with little room', async () => {
  await using f = await fixture({ repoMap: true })
  await f.harness.agent.run('Fix `normalize`', {
    mask: (text) => text.replaceAll('visibleRows', 'masked'),
  })
  assert.doesNotMatch(f.prompts[0]!, /Repository map/)
  await f.harness.agent.run('fix using extra data', { recoveryPrompt: 'fix' })
  assert.doesNotMatch(f.prompts.at(-1)!, /Repository map/)
  await using small = await fixture({ repoMap: true, contextTokens: 5900 })
  await small.harness.agent.run('Fix visibleRows')
  assert.doesNotMatch(small.prompts[0]!, /Repository map/)
})

test('map does not traverse links or protected files and flags incomplete coverage', async () => {
  await using f = await fixture()
  await using outside = await mkdtempDisposable(join(tmpdir(), 'aicode-out-'))
  await writeFile(join(outside.path, 'other.ts'), 'export const hiddenSecret=1')
  await f.put('.env.ts', 'export const privateConfig=1')
  await symlink(outside.path, join(f.root, 'link'), 'junction')
  const out = await f.map()
  assert.match(out, /\[partial index\]/)
  assert.doesNotMatch(out, /privateConfig|hiddenSecret|\.env|other\.ts/)
  await assert.rejects(f.map({ path: 'link/other.ts' }), /Links/)
})

test('a checked map identifies callers without changing tools or prescribing an algorithm', async () => {
  let step = 0
  await using f = await fixture({
    checkCode: true,
    repoMap: true,
    model: {
      async complete({ tools, messages }) {
        step++
        assert.deepEqual(tools, f.harness.tools.specs())
        const system = messages[0]!.content
        const user = messages[1]!.content
        if (step === 1) {
          assert.match(user, /Repository map.*client\.ts/)
          assert.doesNotMatch(user, /extra\.ts/)
          assert.doesNotMatch(system, /Follow imports/)
          return {
            content: '',
            calls: [{ name: 'read', id: 'r', arguments: JSON.stringify({ path: 'table.ts' }) }],
          }
        }
        assert.doesNotMatch(user, /Repository map/)
        if (step === 2) {
          assert.doesNotMatch(system, /homomorphic mapped type/)
          return { content: '', calls: [{ name: 'list', id: 'l', arguments: '{}' }] }
        }
        return { content: 'ok', calls: [] }
      },
    },
  })
  await f.put('extra.ts', 'export function visibleRows() {}')
  assert.match(await f.map({ query: 'visibleRows' }), /extra\.ts/)
  await f.harness.agent.run('Update visibleRows to preserve tuple order')
  assert.equal(step, 3)
})

test('large maps keep the requested symbol and stay within the response budget', async () => {
  await using f = await fixture()
  const many = Array.from({ length: 110 }, (_, i) => 'export const constant' + i + ' = ' + i).join(
    '\n',
  )
  for (let i = 0; i < 49; i++) await f.put('file' + i + '.ts', many)
  const out = await f.map({ limit: 50 })
  assert.match(out, /\[truncated\]/)
  assert.ok(estimate(out) <= 1600)
  assert.match(await f.map({ query: 'constant109' }), /^file\d+\.ts.*L110.*constant109/)
})
