import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { test, type TestContext } from 'node:test'
import { boot } from '../src/core/index.ts'
import { extensions } from '../src/plugins/extensions/index.ts'
import { permissions, toolkit } from '../src/plugins/tools.ts'

async function directory(t: TestContext) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'aicode-extensions-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

function plugin(value: string, fail = false) {
  return `export default {name:'example', inject:['tools'],async apply(ctx) {
    ctx.effect(()=>ctx.tools.add({name:'hello', access:'read',description:'${value}',parameters:{type:'object'},async execute(){return 'ok'}}))
    ${fail ? 'await Promise.resolve(); throw Error("broken")' : ''}
  }}`
}

function entry(source: string) {
  return {
    name: 'example',
    description: 'Test Tools',
    path: './entry.mts',
    sha256: createHash('sha256').update(source).digest('hex'),
  }
}

test('catalog metadata is inert and the pinned entry remains enforced through reload and uninstall', async (t) => {
  const root = await directory(t)
  const catalog = join(root, 'catalog.json')
  const path = join(root, 'entry.mts')
  const source = `import { caption } from './caption.mjs'
  const label:string=caption
  ${plugin('caption').replace("'caption'", 'label')}`
  const item = entry(source)
  await writeFile(catalog, JSON.stringify([item]))
  await writeFile(path, 'throw Error("must not execute")')
  const app = await boot([toolkit(), permissions(), extensions({ catalog })])
  t.after(app.fiber.dispose)
  assert.deepEqual(app.extensions.catalog('TOOLS'), [{ ...item, path }])
  assert.deepEqual(app.extensions.catalog('missing'), [])
  assert.deepEqual(app.extensions.list(), [])
  await assert.rejects(app.extensions.install('example'), /SHA-256/)
  await assert.rejects(app.extensions.load(path), /install/i)
  await writeFile(join(root, 'caption.mjs'), 'export const caption="verified"')
  await writeFile(path, source)
  const copy = app.extensions.catalog()[0]
  assert.ok(copy)
  copy.sha256 = '0'.repeat(64)
  assert.equal(await app.extensions.install('example'), 'example')
  assert.equal(app.tools.specs()[0]?.description, 'verified')
  await app.extensions.reload('example')
  await writeFile(path, 'throw Error("must not execute")')
  await assert.rejects(app.extensions.reload('example'), /SHA-256/)
  assert.equal(app.tools.specs()[0]?.description, 'verified')
  await app.extensions.unload('example')
  assert.deepEqual(app.tools.specs(), [])
  await assert.rejects(app.extensions.install('example'), /SHA-256/)
})

test('catalog rejects nonlocal, malformed, duplicate and conflicting entries', async (t) => {
  const root = await directory(t)
  const catalog = join(root, 'catalog.json')
  const source = 'throw Error("must not execute")'
  const item = entry(source)
  const start = () => boot([permissions(), toolkit(), extensions({ catalog })])
  for (const rows of [
    [{ ...item, path: 'https://example.invalid/p.mjs' }],
    [{ ...item, sha256: 'not-a-digest' }],
    [item, { ...item, path: './another.mjs' }],
    [item, { ...item, name: 'other', path: 'entry.mts' }],
  ]) {
    await writeFile(catalog, JSON.stringify(rows))
    await assert.rejects(start())
  }
  await writeFile(
    catalog,
    JSON.stringify([
      { ...item, name: 'tools' },
      { ...entry(plugin('wrong')), name: 'wrong', path: 'wrong.mjs' },
    ]),
  )
  await writeFile(join(root, 'entry.mts'), source)
  await writeFile(join(root, 'wrong.mjs'), plugin('wrong'))
  const app = await start()
  t.after(app.fiber.dispose)
  await assert.rejects(app.extensions.install('tools'), /duplicate/i)
  await assert.rejects(app.extensions.install('wrong'), /name mismatch/i)
  await assert.rejects(app.extensions.install('unknown'), /no such/i)
  assert.deepEqual(app.tools.specs(), [])
})

test('explicit plugin files reload independently and unload only their own effects', async (t) => {
  const path = join(await directory(t), 'hello plugin.mjs')
  await writeFile(path, plugin('one'))
  const start = () =>
    boot([toolkit(), permissions(), extensions({ plugins: [relative(process.cwd(), path)] })])
  const first = await start()
  t.after(first.fiber.dispose)
  const second = await start()
  t.after(second.fiber.dispose)
  assert.deepEqual(first.extensions.list(), [{ name: 'example', path }])
  await assert.rejects(first.extensions.load(path), /duplicate/i)
  await writeFile(path, plugin('two'))
  assert.equal(await first.extensions.reload('example'), 'example')
  assert.equal(first.tools.specs()[0]?.description, 'two')
  assert.equal(second.tools.specs()[0]?.description, 'one')
  await first.extensions.unload('example')
  assert.deepEqual(first.tools.specs(), [])
  assert.equal(await first.extensions.load(path), 'example')
  assert.equal(first.tools.specs()[0]?.description, 'two')
})

test('disposing the application retires the extension manager and every plugin', async (t) => {
  const path = join(await directory(t), 'plugin.mjs')
  await writeFile(path, plugin('one'))
  const app = await boot([toolkit(), permissions(), extensions({ plugins: [path] })])
  const api = app.extensions
  await app.fiber.dispose()
  assert.deepEqual(api.list(), [])
  await assert.rejects(api.load(path))
})

test('duplicate names and failed activation never replace a working extension', async (t) => {
  const root = await directory(t)
  const path = join(root, 'plugin.mjs')
  const other = join(root, 'other.mjs')
  await writeFile(path, plugin('original'))
  await writeFile(other, plugin('duplicate'))
  const app = await boot([toolkit(), permissions(), extensions()])
  t.after(app.fiber.dispose)
  await app.extensions.load(path)
  await assert.rejects(app.extensions.load(other), /duplicate/i)
  await writeFile(path, 'export default {name:"different",apply(){}}')
  await assert.rejects(app.extensions.reload('example'), /rename/)
  await writeFile(path, plugin('candidate', true))
  await assert.rejects(app.extensions.reload('example'), /broken/)
  await writeFile(path, 'export default {name:"example",inject:["missing"],apply(){}}')
  await assert.rejects(app.extensions.reload('example'), /missing/i)
  assert.deepEqual(app.extensions.list(), [{ name: 'example', path }])
  assert.equal(app.tools.specs()[0]?.description, 'original')
})

test('skills expose only a read tool, list metadata on demand and never follow links', async (t) => {
  const root = await directory(t)
  const catalog = join(root, 'catalog')
  const folder = join(catalog, 'hello')
  const special = join(root, 'fallback')
  const path = join(folder, 'SKILL.md')
  await mkdir(folder, { recursive: true })
  await mkdir(special)
  await writeFile(join(special, 'SKILL.md'), '# Extra guides\nsecret')
  const header = '---\r\nname: local\r\ndescription: "Scan code"\r\n---\r\n'
  await writeFile(path, header + 'private')
  await symlink(special, join(catalog, 'alias'), 'junction')
  const app = await boot([
    toolkit(),
    permissions(),
    extensions({ skills: [catalog, join(special, 'SKILL.md')] }),
  ])
  t.after(app.fiber.dispose)
  assert.deepEqual(
    app.tools.specs().map((s) => s.name),
    ['skill'],
  )
  const ask = async (args: object) => {
    const [item] = await app.tools.batch(
      [{ name: 'skill', arguments: JSON.stringify(args), id: 's' }],
      new AbortController().signal,
    )
    assert.ok(item)
    return item
  }
  const listing = await ask({})
  assert.equal(listing.access, 'read')
  assert.match(listing.content, /local.*Scan code/)
  assert.match(listing.content, /fallback.*Extra guides/)
  assert.doesNotMatch(listing.content, /private|secret/)
  await writeFile(path, header + 'updated')
  assert.match((await ask({ name: 'local' })).content, /updated/)
  assert.equal((await ask({ name: '..' })).ok, false)
  await rm(folder, { recursive: true })
  await symlink(special, folder, 'junction')
  const changed = await ask({ name: 'local' })
  assert.equal(changed.ok, false)
  assert.doesNotMatch(changed.content, /secret/)
})

test('oversized and ambiguous skill definitions fail at registration', async (t) => {
  const path = join(await directory(t), 'SKILL.md')
  const start = (...skills: string[]) => boot([permissions(), toolkit(), extensions({ skills })])
  await writeFile(path, 'x'.repeat(65537))
  await assert.rejects(start(path), /64 KiB/)
  await writeFile(path, '# one')
  await assert.rejects(start(path, path), /duplicate/i)
  await assert.rejects(start(''), /path/i)
})
test('batch reload restores all prior plugins when later activation fails', async (t) => {
  const root = await directory(t)
  const first = join(root, 'first.mjs'),
    second = join(root, 'second.mjs')
  const peer = (text: string, broken = false) =>
    plugin(text, broken)
      .replace("name:'example'", "name:'second'")
      .replace("name:'hello'", "name:'another'")
  await writeFile(first, plugin('old1'))
  await writeFile(second, peer('old2'))
  const app = await boot([toolkit(), permissions(), extensions({ plugins: [first, second] })])
  t.after(app.fiber.dispose)
  const values = () => app.tools.specs().map((x) => x.description)
  await writeFile(first, plugin('new1'))
  await writeFile(second, peer('new2', true))
  await assert.rejects(app.extensions.reloadAll(), /broken/)
  assert.deepEqual(values(), ['old1', 'old2'])
  await writeFile(second, peer('new2'))
  await app.extensions.reloadAll()
  assert.deepEqual(values(), ['new1', 'new2'])
})
