import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, opendir, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { guidance } from '../plugins/workspace/instructions.ts'
import { readBytes } from '../plugins/workspace/files.ts'
import { preferences, type Preferences } from '../plugins/tui/settings.ts'
import type { ResourceSet, TerminalResources } from '../plugins/tui/resources.ts'

async function optional<T>(read: () => Promise<T>) {
  try {
    return await read()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return undefined
  }
}

async function read(file: string, limit = 64 * 1024) {
  const { bytes } = await readBytes(file, AbortSignal.timeout(5000), limit)
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
}

async function checkedDirectory(path: string) {
  const info = await lstat(path)
  if (!info.isDirectory() || relative(path, await realpath(path)))
    throw Error('不允许链接目录 · ' + path)
}

async function templates(root: string) {
  const dir = join(root, '.aicode', 'prompts')
  const result = new Map<string, string>()
  if (
    !(await optional(async () => {
      await checkedDirectory(dir)
      return true
    }))
  )
    return result
  let budget = 256 * 1024
  let count = 0
  for await (const file of await opendir(dir)) {
    if (++count > 512) throw Error('模板目录超过 512 项')
    if (!file.name.endsWith('.md')) continue
    const name = file.name.slice(0, -3)
    if (!/^[a-z][\w-]{0,47}$/.test(name) || !file.isFile())
      throw Error('无效的模板文件 · ' + file.name)
    if (result.size >= 64) throw Error('项目模板超过 64 个')
    const body = (await read(join(dir, file.name), Math.min(32768, budget))).trim()
    if (!body || body.includes('\0')) throw Error('无效的模板内容 · ' + name)
    budget -= Buffer.byteLength(body)
    result.set(name, body)
  }
  return result
}

// Store decisions outside the project. A new directory occupying a trusted path does not inherit it.
export async function terminalResources(
  root: string,
  account: string,
  config?: string,
  explicit: readonly string[] = [],
): Promise<TerminalResources> {
  const fingerprint = async () => {
    const { dev, ino, birthtimeNs } = await stat(root, { bigint: true })
    return createHash('sha256').update([root, dev, ino, birthtimeNs].join('\0')).digest('hex')
  }
  const id = await fingerprint()
  const trust = join(account, id + '.trust')
  const prefs = join(account, id + '.tui.json')
  async function prepare() {
    if ((await fingerprint()) !== id || relative(root, await realpath(root)))
      throw Error('项目身份发生变化，请重启')
    await optional(() => checkedDirectory(account))
  }
  async function persist(path: string, text: string) {
    await mkdir(account, { recursive: true, mode: 0o700 })
    await prepare()
    const temp = path + '.' + randomUUID()
    try {
      await writeFile(temp, text, { flag: 'wx', mode: 0o600 })
      await rename(temp, path)
    } finally {
      await optional(() => unlink(temp))
    }
  }
  async function project(trusted: boolean) {
    const data: Pick<ResourceSet, 'templates' | 'message' | 'trusted'> = {
      trusted,
      templates: new Map(),
    }
    if (trusted) {
      if (!explicit.some((path) => /^(?:\.\/)?AGENTS\.md$/.test(path)))
        data.message = await optional(() => guidance(root, ['AGENTS.md']))
      if (relative(join(root, '.aicode'), account)) data.templates = await templates(root)
    }
    return data
  }
  async function preferencesFromDisk(): Promise<Preferences> {
    const stored = config ? await read(config) : await optional(() => read(prefs))
    try {
      return { profile: 'pi', ...preferences.parse(JSON.parse(stored ?? '{}')) }
    } catch {
      throw Error('无法读取终端设置 · ' + (config ?? prefs))
    }
  }
  async function load(): Promise<ResourceSet> {
    await prepare()
    const settings = await preferencesFromDisk()
    const trusted = (await optional(() => read(trust, 128))) === id
    return { preferences: settings, ...(await project(trusted)) }
  }
  let initial: ResourceSet
  try {
    initial = await load()
  } catch {
    const settings = config ? await preferencesFromDisk() : { profile: 'pi' as const }
    initial = {
      trusted: false,
      templates: new Map(),
      preferences: settings,
      warning: '项目资源加载失败，已暂停自动载入。用 /reload 查看错误或 /trust 撤销信任。',
    }
  }
  return {
    root,
    initial,
    load,
    async decide(trusted) {
      await prepare()
      const data = await project(trusted)
      return { data, save: () => persist(trust, trusted ? id : 'deny') }
    },
    async save(value) {
      await persist(prefs, JSON.stringify(preferences.parse(value), null, 2) + '\n')
      return config ? '已保存项目偏好 · --tui-config 仍优先生效' : '已保存当前项目的终端偏好'
    },
    async report(text) {
      const path = join(account, 'bug-' + randomUUID() + '.txt')
      await persist(path, text)
      return path
    },
  }
}
