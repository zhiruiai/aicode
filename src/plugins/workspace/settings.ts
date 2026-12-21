import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { relative } from 'node:path'
import { readBytes } from './files.ts'

export async function optional<T>(read: () => Promise<T>) {
  try {
    return await read()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return undefined
  }
}

export async function read(file: string, limit = 64 * 1024) {
  const { bytes } = await readBytes(file, AbortSignal.timeout(5000), limit)
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
}

export async function checkedDirectory(path: string) {
  const info = await lstat(path)
  if (!info.isDirectory() || relative(path, await realpath(path)))
    throw Error('不允许链接目录 · ' + path)
}

// Decisions follow the identity of the directory across restarts.
export async function workspaceSettings(root: string, account: string) {
  const fingerprint = async () => {
    const { dev, ino, birthtimeNs } = await stat(root, { bigint: true })
    return createHash('sha256').update([root, dev, ino, birthtimeNs].join('\0')).digest('hex')
  }
  const id = await fingerprint()
  async function checkRoot() {
    if ((await fingerprint()) !== id || relative(root, await realpath(root)))
      throw Error('项目身份发生变化，请重启')
  }
  async function prepare() {
    await checkRoot()
    await optional(() => checkedDirectory(account))
  }
  async function persist(path: string, text: string, signal?: AbortSignal) {
    await mkdir(account, { recursive: true, mode: 0o700 })
    await prepare()
    const temp = path + '.' + randomUUID()
    try {
      await writeFile(temp, text, { flag: 'wx', mode: 0o600 })
      signal?.throwIfAborted()
      await rename(temp, path)
    } finally {
      await optional(() => unlink(temp))
    }
  }
  return { id, checkRoot, prepare, persist }
}
