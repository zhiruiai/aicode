import assert from 'node:assert/strict'
import { mkdir, mkdtempDisposable, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { createHarness } from '../src/preset.ts'

const source = 'domain/model.ts'
const prompt = 'Re-export Parcel from domain/model.ts through the entry point public/index.ts.'

async function fixture(entry = 'public/index.ts') {
  const dir = await mkdtempDisposable(join(tmpdir(), 'aicode-exports-'))
  const save = async (path: string, text: string) => {
    const file = join(dir.path, path)
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, text)
  }
  await save(source, 'export interface Parcel { id: number }')
  await save('domain/other.ts', 'export interface Parcel { id: number }')
  let next: string | undefined
  const app = await createHarness({
    root: dir.path,
    checkCode: true,
    write: true,
    model: {
      async complete({ messages }) {
        const path = next
        next = undefined
        if (!path) return { content: messages.at(-1)!.content, calls: [] }
        const args = { path, old: '/* touch */', new: '/* edited */' }
        return { content: '', calls: [{ id: '1', name: 'edit', arguments: JSON.stringify(args) }] }
      },
    },
  })
  async function review(contents: string, request = prompt, path = entry) {
    await save(entry, contents + '\n/* touch */')
    if (path === source) await save(source, 'export interface Parcel { id: number }\n/* touch */')
    next = path
    const { answer } = await app.agent.run(request)
    assert.match(answer, /Edited/)
    return answer
  }
  return {
    review,
    save,
    async [Symbol.asyncDispose]() {
      await app.fiber.dispose()
      await dir[Symbol.asyncDispose]()
    },
  }
}

test('entry-first edits detect wrong symbol identity, even for identical type shapes', async () => {
  await using f = await fixture()
  const note = await f.review("export type { Parcel } from '../domain/other.js'")
  assert.match(note, /Public API: public\/index\.ts.*Parcel.*different.*domain\/model\.ts/)
  assert.match(note, /export type \{ Parcel \} from ['"]\.\.\/domain\/model\.js['"]/)
  const explicit = prompt + ' Keep domain/other.ts as a separate implementation.'
  assert.match(await f.review("export * from '../domain/other'", explicit), /different declaration/)
})

test('type-only requests do not suggest creating a runtime binding for a class', async () => {
  await using f = await fixture()
  await f.save(source, 'export class Parcel {}')
  const note = await f.review('export {}', prompt.replace('Parcel', 'type Parcel'))
  assert.match(note, /export type \{ Parcel \}/)
})

test('explicit entries need no prior re-export; suggest a resolvable relative module', async () => {
  await using f = await fixture()
  const request = '更新 domain/model.ts 的 Parcel，通过公共入口 public/index.ts 导出。'
  const note = await f.review('export const revision = 1', request, source)
  assert.match(note, /public\/index\.ts does not export Parcel.*domain\/model\.ts/)
  assert.match(note, /export type \{ Parcel \} from ['"]\.\.\/domain\/model['"]/)
  assert.match(
    await f.review('', 'Update Parcel in domain/model.ts and export it from public/index.ts.'),
    /Public API:/,
  )
  const repeated =
    'Edit public/index.ts and domain/model.ts. Export Parcel through public/index.ts.'
  assert.match(await f.review('', repeated), /does not export Parcel/)
})

test('resolve aliases and star chains while respecting an explicitly requested public name', async () => {
  await using f = await fixture()
  await f.save('domain/middle.ts', "export type {Parcel as RecordAlias} from './model'")
  await f.save('domain/gateway.ts', "export * from './middle'")
  const valid = "export type {RecordAlias as Parcel} from '../domain/gateway'"
  assert.doesNotMatch(await f.review(valid, prompt, source), /Public API:/)
  const renamed = prompt.replace('Parcel', 'Parcel as Delivery')
  assert.doesNotMatch(
    await f.review(valid.replace('as Parcel', 'as Delivery'), renamed, source),
    /Public API:/,
  )
  assert.match(await f.review(valid, renamed), /does not export Delivery.*Parcel as Delivery/)
  for (const kind of ['a type', 'type', 'an interface']) {
    const request = 'Export Parcel as ' + kind + ' from domain/model.ts via public/index.ts.'
    assert.doesNotMatch(await f.review(valid, request), /Public API:/)
  }
})

test('do not guess a source among homonyms or treat filenames and negative instructions as requests', async () => {
  await using f = await fixture()
  const barrel = "export type { Parcel as Other } from '../domain/other'"
  for (const request of [
    'Re-export Parcel via public/index.ts. Review domain/model.ts and domain/other.ts.',
    'Update Parcel in domain/model.ts. Do not re-export it from public/index.ts.',
    'Do not re-export Parcel from domain/model.ts in public/index.ts.',
    'Keep public/index.ts unchanged. Export Parcel from domain/model.ts.',
    'Update exports between domain/model.ts and public/index.ts.',
    'Update Parcel in domain/model.ts, but export Other from public/index.ts.',
  ])
    assert.doesNotMatch(await f.review(barrel, request, source), /Public API:/)
})

test('an unchanged module can supply types but is never the destination or a global veto', async () => {
  await using f = await fixture('index.ts')
  await f.save('routes.ts', 'export interface Route {}\nexport type Link = string')
  const pair = 'Re-export both types in index.ts. Keep routes.ts unchanged.'
  assert.match(await f.review('', pair), /index\.ts does not export Route from routes\.ts/)
  const request =
    'Update Parcel in domain/model.ts. Re-export it in index.ts. Do not touch routes.ts.'
  assert.match(await f.review('', request, source), /index\.ts does not export Parcel/)
  assert.match(
    await f.review('', request.replace('Do not touch', 'Do not modify exports in'), source),
    /index\.ts does not export Parcel/,
  )
  await f.save(
    'routes.ts',
    'export type Route = string\nexport type Link = string\nexport type Extra = string',
  )
  assert.doesNotMatch(await f.review('', pair), /Public API:/)
})

test('export via a declaration entry without any existing exports', async () => {
  await using f = await fixture('base.d.ts')
  const request = 'Update Parcel in domain/model.ts and export via base.d.ts.'
  assert.match(
    await f.review('', request, source),
    /base\.d\.ts does not export Parcel.*from '\.\/domain\/model'/,
  )
})
