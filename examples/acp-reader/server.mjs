import { spawn } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { parseArgs } from 'node:util'
import { desktop } from '../../dist/cli/desktop.js'
import { HttpError, serve } from '../../dist/plugins/web/http.js'

const { values, positionals } = parseArgs({
  options: { model: { type: 'boolean' }, desktop: { type: 'boolean' } },
  allowPositionals: true,
})
if (positionals.length > 1 || (values.model && !positionals[0]?.trim()))
  throw Error('node server.mjs [project-folder --model] [--desktop]')
const cwd = realpathSync.native(positionals[0] || process.cwd())
const cli = join(import.meta.dirname, '../../dist/cli.js')
const agent = spawn(process.execPath, [cli, '--acp', '--root', cwd, '--code'], {
  cwd,
  windowsHide: true,
  stdio: ['pipe', 'pipe', 'ignore'],
  env: values.model
    ? undefined
    : {
        AICODE_PROVIDER: 'custom',
        AICODE_BASE_URL: 'http://127.0.0.1:1/v1',
        AICODE_MODEL: 'offline',
      },
})
const stop = new AbortController()
let seq = 0,
  pending,
  active
const send = (msg) => agent.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n')
function call(method, params) {
  if (pending || stop.signal.aborted) throw Error('Agent unavailable')
  pending = { id: ++seq, ...Promise.withResolvers() }
  send({ id: pending.id, method, params })
  return pending.promise
}
function write(event) {
  if (!active || active.destroyed) return
  if (active.writableLength > 2 * 1024 * 1024) return active.destroy()
  active.write(JSON.stringify(event) + '\n')
}
createInterface({ input: agent.stdout }).on('line', (line) => {
  const { method, id, result, error, params } = JSON.parse(line)
  if (method && id !== undefined) {
    if (method === 'session/request_permission')
      send({ id, result: { outcome: { outcome: 'cancelled' } } })
    else send({ id, error: { code: -32601, message: 'Unsupported client method' } })
  } else if (method === 'session/update') {
    const u = params.update
    if (u.sessionUpdate === 'agent_message_chunk' && u.content.type === 'text')
      write({ text: u.content.text })
    if (u.sessionUpdate === 'tool_call') write({ note: '→ ' + u.title })
    if (u.sessionUpdate === 'tool_call_update' && u.status) write({ note: '  ' + u.status })
  } else if (pending && pending.id === id) {
    if (error) pending.reject(Error('ACP ' + error.code))
    else pending.resolve(result)
    pending = undefined
  }
})
agent.stdin.on('error', () => agent.kill())
process.once('exit', () => agent.kill())
agent.once('close', () => {
  stop.abort()
  pending?.reject(Error('AICode exited. Check dist/cli.js and model settings.'))
  active?.end()
})
const init = await call('initialize', {
  protocolVersion: 1,
  clientCapabilities: {},
  clientInfo: { name: 'aicode-reader', version: '1.0' },
})
if (init.protocolVersion !== 1 || init.agentInfo?.name !== 'aicode') throw Error('Unexpected agent')
const { version } = init.agentInfo
const { sessionId } = await call('session/new', { cwd, mcpServers: [] })
if (!sessionId) throw Error('Session unavailable')
const server = await serve(
  async (path, body, res) => {
    if (path === '/info') return { cwd, model: !!values.model, version }
    if (!values.model || path !== '/ask') throw new HttpError(403, 'Unavailable')
    if (typeof body?.prompt !== 'string' || !body.prompt.trim() || body.prompt.length > 4000)
      throw new HttpError(400, 'Invalid prompt')
    if (active) throw new HttpError(409, 'Busy')
    if (res.destroyed) return
    active = res
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8' })
    res.flushHeaders()
    res.once('close', () => {
      if (active === res && !res.writableEnded)
        send({ method: 'session/cancel', params: { sessionId } })
    })
    try {
      const { stopReason } = await call('session/prompt', {
        sessionId,
        prompt: [{ type: 'text', text: body.prompt }],
      })
      write({ note: 'session/prompt · ' + stopReason, done: true })
    } catch {
      write({ error: '请求失败，请检查模型配置及网络。' })
    } finally {
      active = undefined
      res.end()
    }
  },
  import.meta.url,
)
console.log(
  'AICode',
  version,
  '· ACP 1 · initialize OK · session/new OK ·',
  values.model ? 'read-only' : 'offline',
)
if (stop.signal.aborted) await server.close()
else {
  stop.signal.addEventListener('abort', () => void server.close(), { once: true })
  if (!values.desktop) console.log(server.url)
  else
    try {
      await desktop(server.url, stop.signal)
    } finally {
      agent.stdin.end()
      stop.abort()
    }
}
