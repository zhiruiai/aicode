import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFile, mkdir, mkdtempDisposable, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import process from 'node:process'
import { offlinePackage } from './offline.mjs'

const root = resolve(import.meta.dirname, '..')
await using temp = await mkdtempDisposable(join(tmpdir(), 'aicode-package-'))
const cwd = join(temp.path, 'standard')
await mkdir(cwd)
const windows = process.platform === 'win32'
const env = { ...process.env }
const secrets = []
for (const [key, value] of Object.entries(env)) {
  if (/(?:API_KEY|TOKEN|PASSWORD|SECRET)$/i.test(key)) {
    if (value.length >= 12) secrets.push(value)
    delete env[key]
  }
  if (/^(?:AICODE_|ANTHROPIC_|OPENAI_|DEEPSEEK_|NODE_OPTIONS$|NODE_PATH$)/i.test(key))
    delete env[key]
}

function commands(cwd, overrides = {}) {
  const local = { ...env, ...overrides }
  function run(command, args, expected = 0) {
    const result = spawnSync(command, args, {
      cwd,
      env: local,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 120_000,
    })
    if (result.error) throw result.error
    assert.equal(
      result.status,
      expected,
      `${command} ${args.join(' ')}\n${result.stderr}\n${result.stdout}`,
    )
    return result.stdout.trim()
  }

  function npm(...args) {
    const cli =
      process.env.npm_execpath ??
      (windows && join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js'))
    args.push('--offline', '--ignore-scripts', '--no-audit', '--no-fund', '--no-update-notifier')
    return cli ? run(process.execPath, [cli, ...args]) : run('npm', args)
  }

  function bin(flags, status) {
    const args = Array.isArray(flags) ? flags : [flags]
    return windows
      ? run(
          local.ComSpec ?? 'cmd.exe',
          ['/d', '/c', 'node_modules\\.bin\\aicode.cmd', ...args],
          status,
        )
      : run('./node_modules/.bin/aicode', args, status)
  }
  return { run, npm, bin, env: local }
}

const { run, npm, bin, env: consumerEnv } = commands(cwd)
const [pack] = JSON.parse(npm('pack', '--json', root))
assert.equal(basename(pack.filename), pack.filename)
const files = new Set(pack.files.map((file) => file.path))
const assets = [
  'assets/aicode.svg',
  'examples/rsi.json',
  'examples/rsi-frontend.json',
  'dist/plugins/web/index.html',
  'dist/plugins/web/style.css',
]
const allowed =
  /^(?:package\.json|README\.md|LICENSE(?:\.md)?|dist\/(?:[\w-]+\/)*[\w.-]+\.(?:js|d\.ts)|docs\/(?:[\w-]+\/)*[\w.-]+\.md)$/
for (const path of files)
  assert(allowed.test(path) || assets.includes(path), `Unexpected package file ${path}`)
for (const path of [
  'LICENSE',
  'README.md',
  'docs/acp.md',
  'docs/evaluation.md',
  'docs/comparison.md',
  'docs/rc11.md',
  'docs/rc12.md',
  'docs/rc13.md',
  'docs/rc14.md',
  'docs/rc15.md',
  'docs/rc16.md',
  'docs/rc17.md',
  'docs/rc18.md',
  'docs/rc19.md',
  'docs/rc20.md',
  'docs/rc21.md',
  'docs/models.md',
  'docs/rpc.md',
  'docs/release.md',
  'docs/sandbox.md',
  'docs/terminal.md',
  'docs/web.md',
  'docs/workflows.md',
  'package.json',
  'dist/index.js',
  'dist/index.d.ts',
  'dist/cli.js',
  'dist/plugins/web/client.js',
  ...assets,
]) {
  assert(files.has(path), `Missing package file ${path}`)
}

// Reuse locked registry resolutions so a clean npm ci cache is sufficient offline.
const { packages } = JSON.parse(await readFile(join(root, 'package-lock.json'), 'utf8'))
const consumer = {
  name: 'aicode-consumer',
  private: true,
  type: 'module',
  dependencies: {
    typescript: packages['node_modules/typescript'].version,
    '@types/node': packages['node_modules/@types/node'].version,
  },
}
await writeFile(join(cwd, 'package.json'), JSON.stringify(consumer))
await writeFile(
  join(cwd, 'package-lock.json'),
  JSON.stringify({ lockfileVersion: 3, packages: { ...packages, '': consumer } }),
)
npm('install', './' + pack.filename)

const credential =
  /\b(?:sk-|gh[pousr]_|github_pat_|npm_)[\w-]{20,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|Bearer\s+[\w.=-]{20,}|(?:api_key|_authToken)["']?\s*[:=]\s*["']?[\w-]{16,}/i
const examples = []
for (const path of files) {
  const data = await readFile(join(cwd, 'node_modules', pack.name, path), 'utf8')
  if (assets.includes(path)) {
    const source = await readFile(join(root, path.replace(/^dist\//, 'src/')), 'utf8')
    assert(data === source, `Stale package asset ${path}`)
  }
  if (path.endsWith('.md')) {
    for (const [, code] of data.matchAll(/```ts\r?\n([\s\S]*?)\r?\n```/g)) {
      const name = 'example-' + examples.length + '.ts'
      examples.push(name)
      await writeFile(join(cwd, name), code)
    }
  }
  assert(
    !credential.test(data) && !secrets.some((key) => data.includes(key)),
    `Possible secret in ${path}`,
  )
}

consumerEnv.HOME = consumerEnv.USERPROFILE = cwd
assert.equal(bin('--version'), pack.version)
assert.match(bin('--help'), /aicode/i)
assert.match(bin('--help'), /--test-first/)
assert.match(bin('--help'), /--focus/)
assert.match(bin('--help'), /--repo-map/)
assert.equal(JSON.parse(bin('--doctor', 1)).ready, false)

await writeFile(join(cwd, 'sample.txt'), 'offline probe')
await writeFile(join(cwd, 'box.ts'), 'export type Box<T> = {value:T}')
await writeFile(
  join(cwd, 'smoke.ts'),
  `
import assert from 'node:assert/strict'
import { acp, createHarness, interactive, type Model } from ${JSON.stringify(pack.name)}
import { tui } from ${JSON.stringify(pack.name + '/tui')}
import { web } from ${JSON.stringify(pack.name + '/web')}

assert.equal(typeof tui, 'function')
const root = process.cwd()
assert.equal(typeof acp({ root }).run, 'function')
const ui = web({ root, model: 'offline', access: 'read', persistent: false })
const model: Model = {
  async complete({ messages, tools, finalAnswerOnly }) {
    const last = messages.at(-1)
    if (last?.role === 'tool') {
      assert.equal(finalAnswerOnly, true)
      assert.deepEqual(tools.map(tool=>tool.name), ['read'])
      assert.match(last.content, /offline probe/)
      assert(!messages[1]!.content.includes('export type Box'))
      assert.match(messages.at(-2)!.content, /export type Box/)
      return { content: 'done', calls: [] }
    }
    assert(tools.some(tool => tool.name === 'read'))
    assert(messages[1]!.content.includes('export type Box<T> = {value:T}'))
    const calls = ['box.ts','sample.txt'].map(path=>({id:path,name:'read',arguments:JSON.stringify({path})}))
    return { content: '', calls }
  },
}
const app = await createHarness({ model, focus:true, repoMap:true, testFirst:true, steps: 2, plugins: [interactive(), ui.plugin] })
try {
  const reports: boolean[] = []
  app.on('code/cases', ({phase, total, passed}) => {
    assert.equal(phase, 'baseline')
    assert.equal(passed, total)
  })
  app.on('code/probe', ({ passed, recheck, observation }) => {
    assert.equal(recheck, false)
    assert.equal(!!observation, reports.length === 1)
    reports.push(passed)
  })
  app.on('code/alternative', (outcome) => {
    const supported: 'also-passed' | 'fixes-failure' = outcome
    assert.fail('Unexpected alternate implementation: ' + supported)
  })
  app.on('code/check', (errors) => assert.equal(errors.length, 0))
  app.on('code/renamed', (paths) => assert.ok(paths.length))
  const [map] = await app.tools.batch([
    {name:'code', id:'map', arguments: JSON.stringify({op:'map',path:'box.ts',limit:1})}
  ],new AbortController().signal)
  assert.match(map.content,/^box[.]ts L1 type Box/)
  assert(!map.content.includes('value:T'))
  const [baseline] = await app.tools.batch([{
    name:'type_cases', id:'cases', arguments: JSON.stringify({
      setup:"import type { Box } from './box'",
      cases:[{name:'value',actual:'Box<1>',expected:'{value:1}'}]
    })
  }],new AbortController().signal)
  assert.match(baseline.content,/1[/]1 passed/)
  const source = 'type Example = AICodeExpect<AICodeEqual<1, 2>>'
  const [example] = await app.tools.batch(
    [{name:'code', id:'probe', arguments: JSON.stringify({op:'probe', source})}],
    new AbortController().signal
  )
  assert.match(example.content, /actual: 1 .*expected: 2/)
  assert.match(example.content, /No workspace file was checked or changed/)
  assert.deepEqual(reports, [false])
  const [view] = await app.tools.batch(
    [{name:'code', id:'view', arguments: JSON.stringify({op:'probe', source: "import type {Box} from './box'; type Match=AICodeEqual<Box<1>,Box<2>>"})}],
    new AbortController().signal
  )
  assert.match(view.content, /no assertion[\\s\\S]*Match = false/)
  assert.deepEqual(reports, [false, true])
  const { origin, hostname } = new URL(await ui.listen())
  assert.equal(hostname, '127.0.0.1')
  for (const path of ['/', '/style.css', '/client.js', '/aicode.svg']) {
    const response = await fetch(origin + path, { redirect: 'error', signal: AbortSignal.timeout(5000) })
    assert.equal(response.status, 200, path)
    assert((await response.text()).trim(), 'Empty Web asset ' + path)
  }
  const result = await app.agent.run('Compare box.ts with sample.txt')
  assert.equal(result.steps, 2)
  assert.equal(result.answer, 'done')
} finally {
  await app.fiber.dispose()
}
const review = await createHarness({
  focus:true, write:true, checkCode:true, learn:false, steps:6,
  model: {
    async complete({tools, messages}) {
      assert.deepEqual(tools,review.tools.specs())
      const last = messages.at(-1)!
      if (last.role === 'user') {
        assert.deepEqual(tools.find(t=>t.name==='edit')?.parameters.required, ['path'])
        assert.match(last.content,/export type Box/)
        return { content:'', calls:[{ name:'edit',id:'readonly',arguments:JSON.stringify({
          path:'box.ts', whole:true, new:'export type Box<T> = {readonly value:T}'
        }) }] }
      }
      if (last.role === 'tool' && last.id !== 'repeat') {
        const first = last.id === 'readonly'
        assert.match(last.content, first ? /No new errors/ : /probe passed/)
        if (!first) assert.doesNotMatch(last.content,/reused/)
        const source = "import type {Box} from './box'\\ntype Check = AICodeExpect<AICodeEqual<Box<1>,{readonly value:1}>>"
        return {content:'',calls:[{name:'code',id:first?'check':'repeat',arguments:JSON.stringify({op:'probe',source})}]}
      }
      assert.match(last.content,/probe passed .*reused/)
      return {content:'verified',calls:[]}
    },
  },
})
try {
  const signal = new AbortController().signal
  const focused = await review.agent.run('Make Box.value readonly in box.ts')
  assert.equal(focused.steps,4)
  assert.equal(focused.answer,'verified')
  const content = 'export type Options<T, K extends keyof T> = Pick<T,K> & Partial<Omit<T,K>>;'
  const [written] = await review.tools.batch([
    {name:'write', id:'options', arguments: JSON.stringify({path:'options.d.ts',content})},
  ], signal)
  assert.match(written.content, /Assignable to Options<.*both: true/)
  const source = [
    "import type {Options} from './options'",
    "type Settings = Options<{port: number, path: string}, 'port'>",
    'const single: Settings = {port: 4}',
    '// @ts-expect-error',
    'const mixed: Settings = {port: 4, path: "here"}',
  ].join('\\n')
  const [finding] = await review.tools.batch([
    {name:'code', id:'negative', arguments: JSON.stringify({op:'probe', source})},
  ], signal)
  assert.match(finding.content, /TS2578[\\s\\S]*Candidate passes this probe in memory only/)
} finally {
  await review.fiber.dispose()
}
`,
)
run(process.execPath, [
  'node_modules/typescript/bin/tsc',
  '--strict',
  '--skipLibCheck',
  'false',
  '--noEmitOnError',
  '--module',
  'NodeNext',
  '--target',
  'ES2024',
  '--types',
  'node',
  'smoke.ts',
  ...examples,
])
run(process.execPath, ['smoke.js'])
process.stdout.write(
  `Verified ${pack.filename} (${files.size} files, ${pack.size} bytes), CLI, SDK and ${examples.length} documented examples offline\n`,
)
const offline = await offlinePackage({ cwd, pack, packages, commands })
async function save(file) {
  const destination = join(root, 'release')
  const filename = basename(file)
  const digest = createHash('sha256')
    .update(await readFile(file))
    .digest('hex')
  await mkdir(destination, { recursive: true })
  await copyFile(file, join(destination, filename))
  await writeFile(join(destination, filename + '.sha256'), digest + '  ' + filename + '\n')
  process.stdout.write('Local artifact: ' + filename + '  sha256=' + digest + '\n')
}
if (process.argv.includes('--save')) {
  await save(join(cwd, pack.filename))
  await save(offline)
}
