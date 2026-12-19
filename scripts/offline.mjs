import assert from 'node:assert/strict'
import { copyFile, mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import process from 'node:process'

const readManifest = async (dir) => JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'))
const writeManifest = (dir, data) => writeFile(join(dir, 'package.json'), JSON.stringify(data))
const removed = ['scripts', 'devDependencies', 'peerDependencies', 'peerDependenciesMeta']

export async function offlinePackage({ cwd, pack, packages, commands }) {
  // Siblings keep both the build and the empty-cache test outside the regular consumer.
  const stage = join(dirname(cwd), 'builder')
  const project = join(dirname(cwd), 'offline')
  const cache = join(dirname(cwd), 'cache')
  for (const dir of [stage, project, cache]) await mkdir(dir)

  // Use only the checked first-party files from the standard tarball.
  const source = join(cwd, 'node_modules', pack.name)
  for (const { path } of pack.files) {
    if (path === 'package.json') continue
    const file = join(stage, path)
    await mkdir(dirname(file), { recursive: true })
    await copyFile(join(source, path), file)
  }
  const manifest = await readManifest(source)
  for (const key of removed) delete manifest[key]
  const runtime = Object.fromEntries(
    Object.entries(packages).filter(([path, entry]) => path && !entry.dev),
  )
  const ts = { ...packages['node_modules/typescript'] }
  delete ts.dev
  runtime['node_modules/typescript'] = ts
  manifest.dependencies.typescript = ts.version
  await writeManifest(stage, manifest)
  await writeFile(
    join(stage, 'package-lock.json'),
    JSON.stringify({ lockfileVersion: 3, packages: { '': manifest, ...runtime } }),
  )
  const builder = commands(stage)
  builder.npm('ci', '--omit=dev')
  manifest.bundleDependencies = Object.keys(manifest.dependencies)
  await writeManifest(stage, manifest)
  const [bundle] = JSON.parse(builder.npm('pack', '--json'))
  assert.equal(bundle.filename, pack.filename)
  const archive = join(stage, pack.filename.replace(/\.tgz$/, '-offline.tgz'))
  await rename(join(stage, bundle.filename), archive)

  const clean = commands(project, { HOME: project, USERPROFILE: project })
  await writeManifest(project, { name: 'offline-consumer', private: true, type: 'module' })
  clean.npm('install', archive, '--cache', cache)
  const installed = join(project, 'node_modules', pack.name)
  assert.deepEqual(await readManifest(installed), manifest)
  for (const [path, entry] of Object.entries(runtime)) {
    const dep = join(installed, path)
    assert.equal((await readManifest(dep)).version, entry.version, path)
    const files = await readdir(join(stage, path))
    for (const name of files.filter((s) =>
      /^(licen[cs]e|notice|copying|thirdpartynotice)/i.test(s),
    )) {
      const original = await readFile(join(stage, path, name))
      assert(
        original.equals(await readFile(join(dep, name))),
        'Changed notice: ' + path + '/' + name,
      )
    }
  }

  // Fail closed if the CLI or SDK tries to load a module up the temp directory tree.
  await writeFile(
    join(project, 'local.mjs'),
    `
import { registerHooks } from 'node:module'
import { fileURLToPath } from 'node:url'
import { sep } from 'node:path'
registerHooks({
  resolve(specifier, context, nextResolve) {
    const result = nextResolve(specifier, context)
    if (result.url.startsWith('file:') && !fileURLToPath(result.url).startsWith(import.meta.dirname + sep))
      throw Error('Resolved outside offline project: ' + result.url)
    return result
  },
})
`,
  )
  Object.assign(clean.env, {
    NODE_OPTIONS: '--import=./local.mjs',
    AICODE_PROVIDER: 'custom',
    AICODE_MODEL: 'offline-probe',
    AICODE_BASE_URL: 'http://127.0.0.1:1/v1',
  })
  assert.equal(clean.bin('--version'), pack.version)
  const doctor = JSON.parse(clean.bin(['--doctor', '--check-code', '--tasks']))
  assert.equal(doctor.ready, true)
  assert.equal(doctor.typescript, true)
  assert.equal(doctor.model, 'offline-probe')
  await writeFile(
    join(project, 'use.ts'),
    "import { offlineProbe } from './probe'\nexport const answer = offlineProbe\n",
  )
  await writeFile(join(project, 'probe.ts'), 'export const offlineProbe = 42\n')
  await writeFile(
    join(project, 'probe.mjs'),
    `
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createHarness } from ${JSON.stringify(pack.name)}
const model = { async complete() { throw Error('Unexpected model request') } }
const approved=[]
const app = await createHarness({ model, checkCode:true, write:true, tasks:true, async approveFile(change) { approved.push(change.path); return true } })
const signal = AbortSignal.timeout(15000)
async function tool(name,args) {
  const [result] = await app.tools.batch([{ id: '1', name, arguments: JSON.stringify(args) }], signal)
  assert(result.ok,result.content)
  return result.content
}
try {
  assert.match(await tool('code',{op:'symbols',path:'probe.ts',query:'offlineProbe'}),/offlineProbe/)
  assert.match(await tool('code',{op:'impact',path:'probe.ts'}),/use[.]ts/)
  const args = {path:'probe.ts',line:1,column:14,query:'renamedProbe'}
  const preview = await tool('code',{op:'rename',...args})
  const version = /^version ([a-f0-9]{16})/.exec(preview)?.[1]
  assert(version,preview)
  await tool('rename',{...args,version})
  assert.deepEqual(approved.sort(),['probe.ts','use.ts'])
  for (const path of approved) assert.match(await readFile(path,'utf8'),/renamedProbe/)
  await assert.rejects(app.agent.run('inspect changes',{session:'probe'}),/Unexpected model request/)
  assert.match(app.tasks.draft('probe'),/inspect changes/)
} finally {
  await app.fiber.dispose()
}
`,
  )
  clean.run(process.execPath, ['probe.mjs'])
  process.stdout.write(
    `Verified ${basename(archive)} (${bundle.size} bytes, ${Object.keys(runtime).length} locked dependencies), empty-cache offline install, CLI, TypeScript navigation, approved rename and task recovery\n`,
  )
  return archive
}
