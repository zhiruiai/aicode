import { realpath } from 'node:fs/promises'
import { isBuiltin, registerHooks } from 'node:module'
import { homedir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { z } from 'zod'
import { blocked, readText, snapshot } from '../workspace/files.ts'

export const pluginName = /^[^\s\p{Cc}]{1,128}$/u
export const pluginFile = /\.m?[tj]s$/i
const localPath = z
  .string()
  .min(1)
  .refine(
    (path) => !/^[\\/]{2}|\p{Cc}/u.test(path) && !path.replace(/^[a-z]:[\\/]/i, '').includes(':'),
    'Expected a local path',
  )
export const bundleLimit = 4 * 1024 * 1024
const sha256 = z
  .string()
  .regex(/^[a-f\d]{64}$/i)
  .toLowerCase()
const companion = z.strictObject({
  path: z
    .string()
    .max(256)
    .regex(/^(?:[\w@.-]+\/)*[\w@.-]+\.(?:m?js|json|css|html|svg|md|txt)$/)
    .refine((path) =>
      path.split('/').every((part) => !blocked(part) && part.toLowerCase() !== 'package.json'),
    ),
  sha256,
})
const pkg = z.strictObject({
  name: z
    .string()
    .max(214)
    .regex(/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/),
  version: z
    .string()
    .max(128)
    .regex(/^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/),
  git: z
    .string()
    .max(512)
    .regex(/^https:\/\/[a-z0-9.-]+(?::\d{1,5})?(?:\/[\w.-]+)+\.git#[a-f0-9]{40}$/)
    .optional(),
  files: z.array(companion).min(1).max(32).optional(),
})
const entry = z.strictObject({
  name: z.string().regex(pluginName),
  description: z
    .string()
    .trim()
    .min(1)
    .max(512)
    .regex(/^[^\p{Cc}]+$/u),
  path: localPath.regex(pluginFile),
  npm: pkg.optional(),
  sha256,
})
export function locate(base: string, { npm, ...item }: z.infer<typeof entry>) {
  const root = npm ? join(base, 'node_modules', npm.name) : base
  if (
    npm &&
    (npm.name.split('/').some(blocked) ||
      !/\.m?js$/i.test(item.path) ||
      item.path.split(/[\\/]/).some((part) => part !== '.' && (!part || blocked(part))))
  )
    throw new Error('Expected a package-relative JavaScript entry')
  return {
    ...item,
    path: resolve(root, item.path),
    ...(npm && { npm: { ...npm, manifest: join(root, 'package.json') } }),
  }
}
export type CatalogEntry = ReturnType<typeof locate>

export function pinnedFiles(item: CatalogEntry) {
  const pins = [{ path: item.path, sha256: item.sha256 }]
  if (item.npm?.files)
    for (const file of item.npm.files)
      pins.push({ ...file, path: join(dirname(item.npm.manifest), file.path) })
  return pins
}

export const packageStore = join(homedir(), '.aicode', 'packages')
export const packageIndex = join(packageStore, 'catalog.json')
const installed = entry.extend({ npm: pkg, id: z.uuid().toLowerCase() })
export type Installed = z.infer<typeof installed>

export async function installedPackages(): Promise<Installed[]> {
  try {
    const rows = installed
      .array()
      .max(128)
      .parse(await readJson(packageIndex))
    for (const key of ['id', 'name'] as const)
      if (new Set(rows.map((row) => row[key])).size !== rows.length)
        throw Error('Duplicate package ' + key)
    return rows
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
}

async function readJson(file: string) {
  const { content } = await readText(file, new AbortController().signal)
  return JSON.parse(content.replace(/^\uFEFF/, ''))
}

export async function readCatalog(file?: string) {
  const entries = new Map<string, CatalogEntry>()
  if (file === undefined) return entries
  const paths = new Set<string>()
  function add(item: CatalogEntry) {
    for (const { path } of pinnedFiles(item)) {
      const key = process.platform === 'win32' || item.npm ? path.toLowerCase() : path
      if (entries.has(item.name) || paths.has(key))
        throw new Error(`Duplicate catalog name or path: ${item.name}`)
      paths.add(key)
    }
    entries.set(item.name, item)
  }
  if (file === '@user') {
    for (const { id, ...row } of await installedPackages()) add(locate(join(packageStore, id), row))
  } else {
    const path = resolve(localPath.parse(file))
    for (const row of entry
      .array()
      .max(128)
      .parse(await readJson(path)))
      add(locate(dirname(path), row))
  }
  return entries
}

export async function verifyEntry(item: CatalogEntry, url = pathToFileURL(item.path).href) {
  if (item.npm) {
    const { manifest, name, version, files } = item.npm
    if (relative(manifest, await realpath(manifest))) throw Error('Package links are not allowed')
    const pkg = await readJson(manifest)
    if (pkg?.name !== name || pkg.version !== version)
      throw new Error(`Expected installed package ${name}@${version}`)
    if (files) {
      const dependencies = [
        'dependencies',
        'optionalDependencies',
        'peerDependencies',
        'bundleDependencies',
        'bundledDependencies',
      ]
      if (
        dependencies.some((key) => pkg[key] === true || Object.keys(pkg[key] ?? {}).length) ||
        Object.keys(pkg.scripts ?? {}).some((key) =>
          /^(?:pre|post)?(?:install|prepare|pack|publish|publishOnly)$/.test(key),
        )
      )
        throw Error(
          'Multi-file packages must be prebuilt without dependencies or lifecycle scripts',
        )
    }
  }
  const instance = new URL(url).search
  const modules = new Map<
    string,
    { source: string; format: 'module' | 'module-typescript' | 'json' }
  >()
  let remaining = bundleLimit
  const signal = new AbortController().signal
  for (const { path, sha256 } of pinnedFiles(item)) {
    if (item.npm && relative(path, await realpath(path)))
      throw Error('Package links are not allowed')
    const { content, hash } = await snapshot(path, signal)
    if (hash !== sha256) throw new Error(`SHA-256 mismatch for ${item.name}`)
    if ((remaining -= Buffer.byteLength(content)) < 0) throw Error('Package files exceed 4 MiB')
    if (!pluginFile.test(path) && !path.endsWith('.json')) continue
    const format = path.endsWith('.json')
      ? 'json'
      : /\.m?ts$/i.test(path)
        ? 'module-typescript'
        : 'module'
    modules.set(path === item.path ? url : pathToFileURL(path).href + instance, {
      source: content,
      format,
    })
  }
  return modules
}

// Supply the exact checked bytes to Node, without reopening the file between
// hashing and evaluation. The unique entry URL preserves relative import resolution.
export async function importPinned(url: string, item: CatalogEntry) {
  const modules = await verifyEntry(item, url)
  const instance = new URL(url).search
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === url) return { shortCircuit: true, url, format: modules.get(url)!.format }
      if (
        !item.npm?.files ||
        !context.parentURL ||
        !modules.has(context.parentURL) ||
        isBuiltin(specifier)
      )
        return next(specifier, context)
      if (/^\.{1,2}\//.test(specifier)) {
        const target = new URL(specifier, context.parentURL).href + instance
        const file = modules.get(target)
        if (file) return { shortCircuit: true, url: target, format: file.format }
      }
      throw Error('Undeclared package import')
    },
    load(target, context, next) {
      const file = modules.get(target)
      return file ? { shortCircuit: true, ...file } : next(target, context)
    },
  })
  try {
    return await import(url)
  } finally {
    hooks.deregister()
  }
}
