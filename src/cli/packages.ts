import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  mkdir,
  mkdtempDisposable,
  readdir,
  realpath,
  rename,
  rm,
  unlink,
  writeFile,
} from 'node:fs/promises'
import { devNull } from 'node:os'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { promisify } from 'node:util'
import { environment, nodeScript } from '../plugins/command.ts'
import {
  bundleLimit,
  type Installed,
  installedPackages,
  locate,
  packageIndex,
  packageStore,
  readCatalog,
  verifyEntry,
} from '../plugins/extensions/catalog.ts'
import type { Flags } from './options.ts'

const execute = promisify(execFile)

// Extract only explicitly pinned files, without a checkout or dependency install.
async function fetchBundle(row: Installed) {
  await using temp = await mkdtempDisposable(join(packageStore, 'staging-'))
  const cwd = temp.path
  const env = {
    ...environment(),
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_GLOBAL: devNull,
    GIT_CONFIG_NOSYSTEM: '1',
  }
  async function run(program: string, ...args: string[]) {
    try {
      return (
        await execute(program, args, {
          cwd,
          env,
          windowsHide: true,
          timeout: 120_000,
          encoding: 'buffer',
          maxBuffer: 1024 * 1024,
        })
      ).stdout
    } catch {
      throw Error(`Failed to fetch ${row.name} using ${program} ${args[0]}`)
    }
  }
  const { git, name, version } = row.npm
  let read: (path: string) => Promise<Buffer>
  if (git) {
    const [url, ref] = git.split('#') as [string, string]
    await run('git', 'init', '--bare', '--template=', '.')
    await run('git', 'fetch', '--no-tags', '--depth=1', url, ref)
    read = (path) => run('git', 'cat-file', 'blob', `${ref}:${path}`)
  } else {
    const script = nodeScript('npm')
    await run(
      script ? process.execPath : 'npm',
      ...(script ? [script] : []),
      'pack',
      '--ignore-scripts',
      '--silent',
      '--prefix',
      cwd,
      '--pack-destination',
      cwd,
      `${name}@${version}`,
    )
    const archive = (await readdir(cwd)).find((file) => file.endsWith('.tgz'))
    if (!archive) throw Error('Missing npm archive')
    read = (path) => run('tar', '-xOf', join(cwd, archive), 'package/' + path)
  }
  const files = new Map([['package.json', await read('package.json')]])
  let remaining = bundleLimit
  for (const { path } of [row, ...(row.npm.files ?? [])]) {
    const file = await read(path)
    if ((remaining -= file.length) < 0) throw Error('Package files exceed 4 MiB')
    files.set(path, file)
  }
  return files
}

async function discard(dir: string) {
  if (dirname(dir) !== packageStore || relative(dir, await realpath(dir)))
    throw Error('Unsafe package directory')
  await rm(dir, { recursive: true })
}

export async function managePackages(v: Flags, positionals: string[], root: string) {
  const action = v.package
  const [name] = positionals
  const fetch = action === 'install' || action === 'update'
  if (Object.keys(v).some((key) => !['package', 'catalog', 'json', 'root'].includes(key)))
    throw Error('Use --package separately from other actions')
  if (action === 'list' && !positionals.length && v.catalog === undefined)
    return installedPackages()
  if (
    !name ||
    positionals.length !== 1 ||
    (!fetch && action !== 'remove') ||
    (fetch ? !v.catalog || v.catalog === '@user' : v.catalog !== undefined)
  )
    throw Error('Expected --package list | install/update NAME --catalog FILE | remove NAME')

  for (const path of [relative(root, packageStore), relative(packageStore, root)])
    if (!isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep))
      throw Error('Workspace and user package store must be separate directories')
  for (const dir of [dirname(packageStore), packageStore]) {
    await mkdir(dir, { recursive: true, mode: 0o700 })
    if (relative(dir, await realpath(dir))) throw Error('Package store links are not allowed')
  }

  // The exclusive writer lock doubles as the new index. Rename publishes and unlocks.
  const lock = join(packageStore, '.lock')
  await writeFile(lock, String(process.pid), { flag: 'wx', mode: 0o600 })
  let created: string | undefined
  let previous: Installed | undefined
  try {
    const rows = await installedPackages()
    previous = rows.find((row) => row.name === name)
    if (action === 'install' && previous) throw Error('Already installed, use --package update')
    if (action !== 'install' && !previous) throw Error('Package is not installed')
    const next = rows.filter((row) => row.name !== name)
    if (fetch) {
      if (next.length >= 128) throw Error('Package limit reached')
      const item = (await readCatalog(v.catalog)).get(name)
      if (!item?.npm) throw Error('Expected a pinned npm catalog entry')
      const { manifest, ...npm } = item.npm
      if (previous && previous.npm.name !== npm.name) throw Error('Package name changed')
      const row = {
        name,
        npm,
        id: randomUUID(),
        description: item.description,
        sha256: item.sha256,
        path: relative(dirname(manifest), item.path).split(sep).join('/'),
      }
      const dir = join(packageStore, row.id)
      const target = locate(dir, row)
      const bundle = await fetchBundle(row)
      await mkdir(dir, { mode: 0o700 })
      created = dir
      for (const [path, data] of bundle) {
        const file = join(dirname(target.npm!.manifest), path)
        await mkdir(dirname(file), { recursive: true })
        await writeFile(file, data, { flag: 'wx' })
      }
      await verifyEntry(target)
      next.push(row)
    }
    const json = JSON.stringify(next)
    if (Buffer.byteLength(json) > 1024 * 1024) throw Error('Package index exceeds 1 MiB')
    await writeFile(lock, json)
    await rename(lock, packageIndex)
  } catch (error) {
    await unlink(lock)
    if (created) await discard(created)
    throw error
  }
  if (previous) {
    const old = join(packageStore, previous.id)
    await discard(old).catch(() =>
      console.warn('Package index updated. Could not remove old directory ' + old),
    )
  }
  return { action, name }
}
