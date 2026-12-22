import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import manifest from './manifest.json' with { type: 'json' }

if (!process.argv[2]) throw Error('Usage: node build.mjs <codex-host checkout>')
const host = resolve(process.argv[2])
const require = createRequire(join(host, 'package.json'))
const modules = join(host, 'node_modules')
const dist = join(import.meta.dirname, 'dist')
const out = join(dist, 'plugins', manifest.id)
const tsc = (...args) =>
  execFileSync(process.execPath, [require.resolve('typescript/bin/tsc'), ...args], {
    cwd: host,
    stdio: 'inherit',
  })

// Use the exact contracts from the target checkout, without installing a second SDK.
tsc('-b', 'packages/adapters/acp')
mkdirSync(out, { recursive: true })
const project = join(dist, 'tsconfig.json')
writeFileSync(
  project,
  JSON.stringify({
    extends: join(host, 'tsconfig.base.json'),
    include: ['../src/**/*.ts'],
    compilerOptions: {
      noEmit: true,
      types: ['node'],
      typeRoots: [join(modules, '@types')],
      paths: {
        '@codexhost/harness-adapter/plugin': [
          join(modules, '@codexhost/harness-adapter/dist/plugin.d.ts'),
        ],
        '@codexhost/*': [join(modules, '@codexhost/*/dist/index.d.ts')],
      },
    },
  }),
)
tsc('-p', project)
await require('esbuild').build({
  entryPoints: [join(import.meta.dirname, 'src/plugin.ts')],
  outfile: join(out, 'plugin.mjs'),
  nodePaths: [modules],
  platform: 'node',
  target: 'node22',
  format: 'esm',
  bundle: true,
  minify: true,
  legalComments: 'eof',
})
copyFileSync(join(import.meta.dirname, 'manifest.json'), join(out, 'manifest.json'))
copyFileSync(join(import.meta.dirname, '../../assets', manifest.icon), join(out, manifest.icon))
copyFileSync(join(import.meta.dirname, '../../LICENSE'), join(out, 'LICENSE'))
copyFileSync(join(host, 'LICENSE'), join(out, 'LICENSE-CodexHost'))
writeFileSync(join(out, '../enabled.json'), JSON.stringify({ version: 1, enabled: [manifest.id] }))
console.log(out)
