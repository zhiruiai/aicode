import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync } from 'node:fs'
import { readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export const officialProviders = ['deepseek', 'openai', 'anthropic', 'openrouter'] as const
export function official(id: string) {
  return officialProviders.some((name) => name === id)
}

// Keep plaintext out of command lines, child environments and temporary files.
// Per-provider entropy prevents a copied record being used for another service.
function protect(action: 'Protect' | 'Unprotect', provider: string, data: Buffer) {
  const root = process.env.SystemRoot ?? 'C:\\Windows'
  const directory = join(root, 'System32', 'WindowsPowerShell', 'v1.0')
  const script = [
    "$ErrorActionPreference='Stop'",
    "[void][Reflection.Assembly]::LoadWithPartialName('System.Security')",
    '$bytes=[Convert]::FromBase64String([Console]::In.ReadToEnd())',
    `$scope=[Text.Encoding]::ASCII.GetBytes('aicode-harness/v1/${provider}')`,
    `$result=[Security.Cryptography.ProtectedData]::${action}($bytes,$scope,'CurrentUser')`,
    '[Console]::Out.Write([Convert]::ToBase64String($result))',
  ].join(';')
  return new Promise<Buffer>((resolve, reject) => {
    const fail = () => reject(Error('Windows DPAPI 无法保护或解密此密钥'))
    const child = execFile(
      join(directory, 'powershell.exe'),
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script],
      {
        cwd: directory,
        env: { SystemRoot: root, WINDIR: root },
        windowsHide: true,
        timeout: 10_000,
        maxBuffer: 65536,
      },
      (error, value) => {
        if (error || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return fail()
        resolve(Buffer.from(value, 'base64'))
      },
    )
    child.stdin!.on('error', fail).end(data.toString('base64'))
  })
}

export function windowsCredentials(
  root = process.env.LOCALAPPDATA,
  kind: 'provider' | 'mcp' | 'gateway' = 'provider',
) {
  // MCP stores a base64url-encoded refresh grant. Keep each namespace disjoint.
  const valid = kind === 'mcp' ? /^[\w-]{1,8192}$/ : /^[!-~]{1,4096}$/
  const matches =
    kind === 'provider'
      ? official
      : (id: string) =>
          id.startsWith(kind + '-') && /^[a-f0-9]{64}$/.test(id.slice(kind.length + 1))
  function locate(id: string, create = false) {
    if (!matches(id)) throw Error('无效的凭据标识')
    if (process.platform !== 'win32' || !root || !/^[a-z]:[\\/]/i.test(root))
      throw Error('持久保存需要 Windows DPAPI，仍可使用内存登录')
    const directory = join(root, 'aicode-harness')
    if (create) mkdirSync(directory, { recursive: true })
    const info = lstatSync(directory, { throwIfNoEntry: false })
    if (info && !info.isDirectory()) throw Error('凭据目录不安全')
    const file = join(directory, id + '.dpapi')
    const entry = lstatSync(file, { throwIfNoEntry: false })
    if (entry && (!entry.isFile() || entry.nlink !== 1 || entry.size > 16384))
      throw Error('凭据文件不安全')
    return { file, exists: !!entry }
  }
  return {
    async read(id: string) {
      const { file, exists } = locate(id)
      if (!exists) return undefined
      const key = (await protect('Unprotect', id, await readFile(file))).toString('utf8')
      if (!valid.test(key)) throw Error('无效的已保存密钥')
      return key
    },
    async save(id: string, key: string) {
      if (!valid.test(key)) throw Error('无效的密钥')
      const { file } = locate(id, true)
      const encrypted = await protect('Protect', id, Buffer.from(key))
      const temp = file + '.' + randomUUID()
      try {
        await writeFile(temp, encrypted, { flag: 'wx', mode: 0o600 })
        await rename(temp, file)
      } finally {
        await rm(temp, { force: true })
      }
    },
    async remove(id: string) {
      const { file } = locate(id)
      await rm(file, { force: true })
    },
  }
}

export function gatewayId(base: string) {
  const url = new URL(base)
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash)
    throw Error('网关凭据需要 HTTPS 基址')
  return 'gateway-' + createHash('sha256').update(url.href).digest('hex')
}

/** Restore only the explicitly selected provider. Environment keys always win. */
export async function withStoredCredential(
  env: NodeJS.ProcessEnv,
  read = windowsCredentials().read,
) {
  const id = env.AICODE_PROVIDER
  if (id === 'custom' && env.AICODE_CREDENTIALS === 'windows-gateway' && !env.AICODE_API_KEY) {
    const key = await windowsCredentials(undefined, 'gateway').read(
      gatewayId(env.AICODE_BASE_URL ?? ''),
    )
    if (!key) throw Error('当前 Windows 用户未配置该网关凭据')
    return { ...env, AICODE_API_KEY: key }
  }
  if (env.AICODE_CREDENTIALS !== 'windows' || !id || !official(id)) return env
  const field = id.toUpperCase() + '_API_KEY'
  if (env[field]) return env
  const key = await read(id)
  return key ? { ...env, [field]: key } : env
}
