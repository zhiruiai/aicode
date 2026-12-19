import assert from 'node:assert/strict'
import { mkdtempDisposable, readFile, readdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { windowsCredentials, withStoredCredential } from '../src/plugins/model/credentials.ts'
import { switchableModelFromEnv } from '../src/plugins/model/index.ts'

test('only an explicitly selected vendor may restore a saved key, without mutating process configuration', async () => {
  const requests: string[] = []
  const read = async (id: string) => {
    requests.push(id)
    return 'user-only-key'
  }
  const env = { AICODE_CREDENTIALS: 'windows', AICODE_PROVIDER: 'deepseek' }
  for (const config of [
    {},
    { AICODE_PROVIDER: 'deepseek' },
    { AICODE_CREDENTIALS: 'windows' },
    { ...env, AICODE_PROVIDER: 'custom' },
    { ...env, AICODE_PROVIDER: 'llama' },
    { ...env, DEEPSEEK_API_KEY: 'configured-key' },
  ])
    assert.equal(await withStoredCredential(config, read), config)
  assert.deepEqual(requests, [])
  const restored = await withStoredCredential(env, read)
  assert.deepEqual(restored, { ...env, DEEPSEEK_API_KEY: 'user-only-key' })
  assert.deepEqual(requests, ['deepseek'])
  assert(!Object.hasOwn(env, 'DEEPSEEK_API_KEY'))
})

test(
  'Windows DPAPI seals credentials per provider, rejects swapped ciphertext and deletes explicitly',
  { skip: process.platform !== 'win32' },
  async () => {
    await using temp = await mkdtempDisposable(join(tmpdir(), 'aicode-vault-'))
    const vault = windowsCredentials(temp.path)
    const fake = 'fictional-key-123456'
    await vault.save('openai', fake)
    assert.equal(await vault.read('openai'), fake)
    const [record] = await readdir(temp.path, { recursive: true })
    assert(record)
    const dir = join(temp.path, record)
    const encrypted = await readFile(join(dir, 'openai.dpapi'))
    assert(!encrypted.includes(fake))
    assert(!encrypted.includes(Buffer.from(fake).toString('base64')))
    await writeFile(join(dir, 'anthropic.dpapi'), encrypted)
    await assert.rejects(
      vault.read('anthropic'),
      (err) => err instanceof Error && !err.message.includes(fake),
    )
    await vault.remove('openai')
    assert.equal(await vault.read('openai'), undefined)
    await assert.rejects(vault.save('../outside', fake))
  },
)

test('OpenRouter exchanges cannot forward known keys, follow redirects, replay failed codes or leak responses', async () => {
  const secret = 'private-startup-key'
  const code = 'dummy-browser-code'
  let sent = 0
  const { models } = switchableModelFromEnv({ DEEPSEEK_API_KEY: secret }, async (_url, init) => {
    sent++
    assert.equal(init?.redirect, 'error')
    assert(!String(init?.body).includes(secret))
    return Response.json({ error: code }, { status: 500 })
  })
  const auth = models.openRouterAuth()
  assert.notEqual(auth.url, models.openRouterAuth().url)
  await assert.rejects(auth.exchange(secret))
  await assert.rejects(auth.exchange('sk-not-an-auth-code'))
  await assert.rejects(models.openRouterAuth().exchange(code, AbortSignal.abort()))
  assert.equal(sent, 0)
  await assert.rejects(
    auth.exchange(code),
    (err) => err instanceof Error && !err.message.includes(code),
  )
  await assert.rejects(auth.exchange(code))
  assert.equal(sent, 1)
  assert.equal(models.snapshot().current, 'deepseek/deepseek-flash')
})
