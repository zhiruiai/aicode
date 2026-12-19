import { execFile } from 'node:child_process'
import { windowsCredentials } from '../model/credentials.ts'

// The macOS interactive parser accepts one bounded line. Its only variable
// fields are an internal hexadecimal slot and a base64url grant.
export function vault(storage: 'windows' | 'system') {
  if (storage === 'windows' || process.platform === 'win32')
    return windowsCredentials(undefined, 'mcp')
  const mac = process.platform === 'darwin'
  if (!mac && process.platform !== 'linux') throw Error('没有可用的系统凭据库')
  const program = mac ? '/usr/bin/security' : '/usr/bin/secret-tool'
  const { HOME, DBUS_SESSION_BUS_ADDRESS, XDG_RUNTIME_DIR } = process.env
  const env = { HOME, DBUS_SESSION_BUS_ADDRESS, XDG_RUNTIME_DIR }
  const service = 'aicode-harness.mcp'
  function run(id: string, action: 'read' | 'save' | 'remove', value?: string) {
    if (!/^mcp-[a-f0-9]{64}$/.test(id) || (value !== undefined && !/^[\w-]{1,8192}$/.test(value)))
      throw Error('无效的 MCP 凭据')
    const write = action === 'save'
    let args: string[]
    let input = value
    if (mac) {
      const key = ['-s', service, '-a', id]
      if (write) {
        args = ['-i']
        input = `add-generic-password -U ${key.join(' ')} -w ${value}\n`
        if (input.length >= 4096) throw Error('MCP 凭据超出钥匙串命令长度限制')
      } else
        args =
          action === 'read'
            ? ['find-generic-password', ...key, '-w']
            : ['delete-generic-password', ...key]
    } else {
      args = write ? ['store', '--label=AICode MCP'] : [action === 'read' ? 'lookup' : 'clear']
      args.push('service', service, 'account', id)
    }
    return new Promise<string | undefined>((resolve, reject) => {
      const fail = () => reject(Error('MCP 无法使用系统凭据库，请检查权限或改用内存登录'))
      const child = execFile(
        program,
        args,
        { cwd: '/', env, timeout: 15000, maxBuffer: 16384 },
        (error, output, diagnostic) => {
          if (error) {
            if (!write && (mac ? error.code === 44 : error.code === 1 && !diagnostic))
              return resolve(undefined)
            return fail()
          }
          const result = output.trim()
          if (action === 'read' && !/^[\w-]{1,8192}$/.test(result)) return fail()
          resolve(action === 'read' ? result : undefined)
        },
      )
      child.stdin!.on('error', fail).end(input)
    })
  }
  return {
    read: (id: string) => run(id, 'read'),
    async save(id: string, key: string) {
      await run(id, 'save', key)
      if (mac && (await run(id, 'read')) !== key) throw Error('MCP 钥匙串写入未生效')
    },
    async remove(id: string) {
      await run(id, 'remove')
    },
  }
}
