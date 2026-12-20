import { emitKeypressEvents, type Key } from 'node:readline'
import { restoreInput } from '../plugins/tui/input.ts'
import type { Model } from '../contracts.ts'
import { validate } from '../plugins/model/config.ts'
import { switchableModelFromEnv, withStoredCredential } from '../plugins/model/index.ts'
import { openRouterAuth } from '../plugins/model/openrouter.ts'
import { redactor } from '../plugins/redaction.ts'

const providers = ['custom', 'openai', 'deepseek', 'anthropic', 'openrouter']
const keyName = (provider: string) =>
  (provider === 'custom' ? 'AICODE' : provider.toUpperCase()) + '_API_KEY'
const secretNames = [...providers.map(keyName), 'AICODE_LLAMA_API_KEY', 'AICODE_GIST_TOKEN']

function listen(cancel: () => void, receive?: (char: string | undefined, key: Key) => void) {
  const { stdin } = process
  function keypress(char: string | undefined, key: Key) {
    const { name, ctrl } = key
    if ((ctrl && (name === 'c' || name === 'd')) || name === 'escape') cancel()
    else receive?.(char, key)
  }
  process.once('SIGINT', cancel).once('SIGTERM', cancel)
  stdin.on('keypress', keypress).once('end', cancel).once('error', cancel)
  return () => {
    stdin.off('keypress', keypress).off('end', cancel).off('error', cancel)
    process.off('SIGINT', cancel).off('SIGTERM', cancel)
  }
}

function needsSetup(env: NodeJS.ProcessEnv) {
  return ![
    'AICODE_PROVIDER',
    'AICODE_MODEL',
    'AICODE_BASE_URL',
    'AICODE_LLAMA_URL',
    ...providers.map(keyName),
  ].some((key) => env[key])
}

// Raw input has no readline history. Delay submission until the current input
// chunk drains so a multiline paste cannot answer a subsequent question.
async function ask(label: string, limit: number, hidden = false) {
  const { stdin, stdout } = process
  const answer = Promise.withResolvers<string>()
  let value = ''
  let pasted: string | undefined
  let failed = false
  let submit: NodeJS.Immediate | undefined
  function fail(reason: Error) {
    failed = true
    answer.reject(reason)
  }
  const cancel = () => fail(new DOMException('已取消配置', 'AbortError'))
  function keypress(char: string | undefined, key: Key) {
    if (failed) return
    const { name, ctrl } = key
    if (submit) return fail(Error('请逐项输入，每次只提交一行'))
    if (name === 'paste-start') {
      if (pasted !== undefined) return fail(Error('请逐项粘贴单行内容'))
      pasted = ''
      return
    }
    if (pasted !== undefined) {
      if (name !== 'paste-end') {
        if (pasted.length + value.length <= limit) pasted += key.sequence ?? ''
        return
      }
      char = pasted
      pasted = undefined
      if (!char) return
    } else if (name === 'return' || name === 'enter') {
      submit = setImmediate(() => answer.resolve(value))
      return
    } else if (name === 'backspace' || (ctrl && name === 'u')) {
      value = ctrl ? '' : Array.from(value).slice(0, -1).join('')
      if (!hidden) stdout.write('\r\x1b[2K' + label + value)
      return
    }
    if (
      !char ||
      /[\p{Cc}\p{Bidi_Control}\u2028\u2029]/u.test(char) ||
      value.length + char.length > limit
    )
      return fail(Error('输入过长或含控制字符，请逐项输入单行内容'))
    value += char
    if (!hidden) stdout.write(char)
  }
  const close = listen(cancel, keypress)
  try {
    stdin.resume()
    stdout.write(label)
    return await answer.promise
  } finally {
    clearImmediate(submit)
    close()
    stdout.write('\r\n')
  }
}

async function authorizeOpenRouter() {
  const auth = openRouterAuth(globalThis.fetch, (code) =>
    secretNames.some((name) => process.env[name] === code),
  )
  process.stdout.write('在浏览器打开以下网址，确认账户与费用限额。\r\n' + auth.url + '\r\n')
  const code = await ask('一次性授权码（不回显） > ', 2048, true)
  if (!code) throw new DOMException('已取消配置', 'AbortError')
  const task = new AbortController()
  const close = listen(() => task.abort())
  try {
    process.stdout.write('正在向 OpenRouter 兑换授权码 · Ctrl+C 取消\r\n')
    return await auth.exchange(code, task.signal)
  } finally {
    close()
  }
}

/** Build an isolated in-memory configuration. Never inherit keys from another target. */
async function setup() {
  const { stdin, stdout } = process
  const raw = stdin.isRaw
  try {
    stdin.setRawMode(true)
    emitKeypressEvents(stdin)
    stdout.write('\x1b[?2004hAICode · 模型配置（仅本次运行）  Ctrl+C 取消\r\n')
    stdout.write('1  Custom    2  OpenAI    3  DeepSeek    4  Anthropic\r\n')
    stdout.write('5  OpenRouter API Key    6  OpenRouter OAuth\r\n')
    const choice = (await ask('提供商 > ', 16)).trim().toLowerCase()
    const oauth = choice === '6' || choice === 'oauth'
    const provider = oauth
      ? 'openrouter'
      : providers.find((p, i) => choice === p || choice === String(i + 1))
    if (!provider) throw Error('请选择提供商 1–6')
    const env: NodeJS.ProcessEnv = { AICODE_PROVIDER: provider }
    const optional =
      provider === 'deepseek' || provider === 'anthropic' || provider === 'openrouter'
    const model = (
      await ask(optional ? '模型名称（回车使用默认值） > ' : '模型名称 > ', 256)
    ).trim()
    if (model) env.AICODE_MODEL = model
    else if (!optional) throw Error('请输入模型名称')
    if (provider === 'custom') {
      const baseURL = (await ask('API 基址（提交后显示，请勿包含密钥） > ', 2048, true)).trim()
      if (/[?#\\]/.test(baseURL) || !/^https?:\/\//i.test(baseURL)) throw Error('无效的 API 基址')
      const target = validate({ model, baseURL })
      env.AICODE_BASE_URL = target.href
      stdout.write('自定义 API 基址  ' + target.href + '\r\n')
      if ((await ask('确认信任此地址？输入 y 继续 > ', 3)).toLowerCase() !== 'y')
        throw new DOMException('已取消配置', 'AbortError')
    }
    const hint = provider === 'custom' ? '不回显，可留空' : '不回显'
    const key = oauth
      ? await authorizeOpenRouter()
      : await ask('API 密钥（' + hint + '） > ', 4096, true)
    if (key) env[keyName(provider)] = key
    return env
  } finally {
    await restoreInput(stdin, raw)
    stdout.write('\x1b[?2004l')
  }
}

export async function terminalModel(force = false) {
  const env =
    force || needsSetup(process.env) ? await setup() : await withStoredCredential(process.env)
  const { model: provider, models: controls, ...selection } = switchableModelFromEnv(env)
  const pinned = Object.fromEntries(secretNames.map((name) => [name, env[name]]))
  const secrets = new Set<string>()
  const filter = () => redactor(pinned, secrets)
  const models = {
    ...controls,
    login(target: string, key: string) {
      // Keep masking failed and revoked keys, including in previously bound streams.
      if (key) secrets.add(key)
      controls.login(target, key)
    },
  }
  const { mask } = filter()
  // A server can echo its own key. Keep it out of a user-selected persistent session.
  const model: Model = {
    async complete(request) {
      const reply = await provider.complete(request)
      return reply.calls.length ? reply : { ...reply, content: mask(reply.content) }
    },
  }
  return { ...selection, models, model, filter }
}
