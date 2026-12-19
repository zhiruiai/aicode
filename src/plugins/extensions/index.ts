import { randomUUID } from 'node:crypto'
import { realpath, stat } from 'node:fs/promises'
import { relative } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Context, Fiber } from 'cordis'
import type { Plugin } from '../../core/index.ts'
import {
  type CatalogEntry,
  importPinned,
  pinnedFiles,
  pluginFile,
  pluginName,
  readCatalog,
} from './catalog.ts'
import { skillTool } from './skills.ts'

export type { CatalogEntry } from './catalog.ts'

export interface ExtensionOptions {
  plugins?: readonly string[]
  skills?: readonly string[]
  /** Local JSON path or @user for managed packages. Read once at startup, no automatic loading. */
  catalog?: string
}
interface Extensions {
  list(): { name: string; path: string }[]
  /** Search names, packages and descriptions. Paths are absolute and results are detached copies. */
  catalog(query?: string): CatalogEntry[]
  /** Mount a trusted local entry in this process after verifying its SHA-256. */
  install(name: string): Promise<string>
  load(path: string): Promise<string>
  reload(name: string): Promise<string>
  reloadAll(): Promise<void>
  unload(name: string): Promise<void>
}

declare module 'cordis' {
  interface Events {
    'skills/list'(entries: { name: string; description: string }[]): void
  }
  interface Context {
    extensions: Extensions
  }
}

async function readPlugin(path: string, pin?: CatalogEntry): Promise<Plugin> {
  if (!pluginFile.test(path) || !(await stat(path)).isFile())
    throw new Error('Expected a local ESM plugin file')
  const url = pathToFileURL(path)
  url.searchParams.set('instance', randomUUID())
  const { default: plugin } = await (pin ? importPinned(url.href, pin) : import(url.href))
  if (
    !plugin ||
    typeof plugin !== 'object' ||
    typeof plugin.name !== 'string' ||
    !pluginName.test(plugin.name) ||
    typeof plugin.apply !== 'function' ||
    (plugin.inject !== undefined &&
      (!Array.isArray(plugin.inject) ||
        !plugin.inject.every((key: unknown) => typeof key === 'string')))
  )
    throw new Error('Expected a default plugin object with name, optional inject and apply')
  if (pin && plugin.name !== pin.name)
    throw new Error(`Catalog name mismatch: expected ${pin.name}`)
  return plugin
}

function manager(ctx: Context, catalog: Map<string, CatalogEntry>): Extensions {
  const installed = new Map<string, { path: string; plugin: Plugin; fiber: Fiber }>()
  ctx.effect(() => () => installed.clear())
  function find(name: string) {
    const entry = installed.get(name)
    if (!entry) throw new Error(`No such extension: ${name}`)
    return entry
  }
  let busy = false
  async function change<T>(operation: () => Promise<T>) {
    ctx.fiber.assertRunning()
    if (busy) throw new Error('Another extension change is in progress')
    busy = true
    try {
      return await operation()
    } finally {
      busy = false
    }
  }
  async function mount(path: string, plugin: Plugin) {
    const fiber = ctx.use(plugin)
    try {
      await fiber
      ctx.fiber.assertRunning()
      if (!fiber.isReady)
        throw new Error(
          `Missing dependencies for ${plugin.name}: ${Object.keys(fiber.inject).join(', ')}`,
        )
      installed.set(plugin.name, { path, plugin, fiber })
      return plugin.name
    } catch (error) {
      await fiber.dispose()
      throw error
    }
  }
  async function load(input: string, pin?: CatalogEntry) {
    function checkName(name: string) {
      if (
        (!pin && catalog.has(name)) ||
        [...ctx.registry.values()].some((runtime) => runtime.name === name)
      )
        throw new Error(`Duplicate plugin name: ${name}`)
    }
    if (pin) checkName(pin.name)
    const path = await realpath(input)
    if (
      !pin &&
      [...catalog.values()]
        .flatMap(pinnedFiles)
        .some((item) => !relative(item.path, path) || !relative(item.path, input))
    )
      throw new Error('Use install(name) for catalog plugins')
    if ([...installed.values()].some((item) => !relative(item.path, path)))
      throw new Error('Duplicate extension path')
    const plugin = await readPlugin(path, pin)
    if (!pin) checkName(plugin.name)
    return mount(path, plugin)
  }
  async function replace(names: string[]) {
    const entries = []
    for (const name of names) {
      const old = find(name)
      const plugin = await readPlugin(old.path, catalog.get(name))
      if (plugin.name !== name) throw new Error('Reload cannot rename an extension')
      entries.push({ name, old, plugin })
    }
    // Dispose dependents first, then remount in registration order.
    const removed = []
    try {
      for (const item of entries.toReversed()) {
        await item.old.fiber.dispose()
        installed.delete(item.name)
        removed.unshift(item)
      }
      for (const { old, plugin } of entries) await mount(old.path, plugin)
    } catch (error) {
      const failures = [error]
      for (const { name } of removed.toReversed()) {
        try {
          await installed.get(name)?.fiber.dispose()
        } catch (release) {
          failures.push(release)
        }
        installed.delete(name)
      }
      for (const { old } of removed) {
        try {
          await mount(old.path, old.plugin)
        } catch (rollback) {
          failures.push(rollback)
        }
      }
      if (failures.length > 1)
        throw new AggregateError(failures, 'Reload and rollback failed: ' + names.join(', '), {
          cause: error,
        })
      throw error
    }
  }
  return {
    list: () => Array.from(installed, ([name, { path }]) => ({ name, path })),
    catalog(query = '') {
      const needle = query.trim().toLowerCase()
      return [...catalog.values()]
        .filter((item) =>
          `${item.name} ${item.npm?.name ?? ''} ${item.description}`.toLowerCase().includes(needle),
        )
        .map((item) => structuredClone(item))
    },
    load: (input) => change(() => load(input)),
    install: (name) =>
      change(() => {
        const item = catalog.get(name)
        if (!item) throw new Error(`No such catalog entry: ${name}`)
        return load(item.path, item)
      }),
    reload: (name) =>
      change(async () => {
        await replace([name])
        return name
      }),
    reloadAll: () => change(() => replace([...installed.keys()])),
    unload: (name) =>
      change(async () => {
        await find(name).fiber.dispose()
        installed.delete(name)
      }),
  }
}

export function extensions({ plugins = [], skills = [], catalog }: ExtensionOptions = {}): Plugin {
  return {
    name: 'extensions',
    inject: skills.length ? ['tools'] : [],
    async apply(ctx) {
      const api = manager(ctx, await readCatalog(catalog))
      if (skills.length) {
        let current = await skillTool(skills)
        ctx.effect(() =>
          ctx.tools.add({ ...current, execute: (args, options) => current.execute(args, options) }),
        )
        ctx.on('skills/list', (entries) => {
          entries.push(...current.entries.map((x) => ({ ...x })))
        })
        ctx.on('resources/prepare', async (stages) => {
          const next = await skillTool(skills)
          stages.push(() => {
            current = next
          })
        })
      }
      for (const path of plugins) await api.load(path)
      ctx.provide('extensions', api)
    },
  }
}
