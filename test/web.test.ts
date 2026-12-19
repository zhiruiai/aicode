import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempDisposable, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createHarness, interactive, type Model } from '../src/index.ts'
import { web } from '../src/plugins/web/index.ts'

async function open(root: string, model: Model) {
  const ui = web({ model: 'mock', root, access: 'test', persistent: false })
  const ctx = await createHarness({
    root,
    model,
    write: true,
    snapshots: true,
    approveFile: ui.approveFile,
    plugins: [interactive('main'), ui.plugin],
  })
  const link = new URL(await ui.listen())
  const { origin } = link
  const headers = {
    origin,
    authorization: 'Bearer ' + link.hash.slice(1),
    'content-type': 'application/json',
  }
  const post = (path: string, data: unknown = {}) =>
    fetch(origin + path, { method: 'POST', headers, body: JSON.stringify(data) })
  return { origin, headers, post, ctx, [Symbol.asyncDispose]: ctx.fiber.dispose }
}

test('web interface binds loopback, requires token and exact origin, and restricts browser commands', async () => {
  await using app = await open(process.cwd(), {
    async complete() {
      throw Error('no model expected')
    },
  })
  const { origin, headers } = app
  assert.match(origin, /^http:\/\/127\.0\.0\.1:/)
  const page = await fetch(origin)
  assert.match(page.headers.get('Content-Security-Policy')!, /frame-ancestors 'none'/)
  assert.ok(!(await page.text()).includes(headers.authorization.slice(7)))
  assert.equal((await fetch(origin + '/state', { method: 'POST' })).status, 403)
  assert.equal(
    (
      await fetch(origin + '/state', {
        method: 'POST',
        headers: { ...headers, origin: 'https://external.invalid' },
        body: '{}',
      })
    ).status,
    403,
  )
  assert.equal(
    (await app.post('/command', { line: '/load ./evil.js', session: 'main', revision: 0 })).status,
    400,
  )
  assert.equal((await app.post('/state')).status, 200)
  assert.equal((await app.post('/run', { prompt: 'x'.repeat(300000) })).status, 413)
})

test('web edits require a one-shot decision and support undo and fork without leaking reasoning', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'aicode-browser-'))
  const path = join(dir.path, 'index.ts')
  await writeFile(path, 'export const num = 41')
  let step = 0
  await using app = await open(dir.path, {
    async complete({ onText }) {
      if (!step++)
        return {
          reasoning: 'private',
          content: '',
          calls: [
            {
              id: 'x',
              name: 'edit',
              arguments: JSON.stringify({ path: 'index.ts', old: '41', new: '42' }),
            },
          ],
        }
      onText('done')
      return { content: 'done', calls: [] }
    },
  })
  const response = await app.post('/run', { prompt: 'fix', session: 'main', revision: 0 })
  assert.equal(response.status, 200)
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader()
  let log = ''
  while (true) {
    const { value, done } = await reader.read()
    if (done) break
    log += value
    const decision = log
      .split('\n')
      .slice(0, -1)
      .map((v) => JSON.parse(v))
      .find((e) => e.type === 'approval')
    if (decision && !log.includes('"type":"done"') && step === 1) {
      assert.match(decision.detail, /\+export const num = 42/)
      assert.equal(await readFile(path, 'utf8'), 'export const num = 41')
      assert.equal((await app.post('/decision', { id: 'wrong', accept: true })).status, 409)
      assert.equal((await app.post('/decision', { id: decision.id, accept: true })).status, 200)
      assert.equal((await app.post('/decision', { id: decision.id, accept: true })).status, 409)
      step = 2
    }
  }
  assert.match(log, /"type":"done"/)
  assert.doesNotMatch(log, /private/)
  assert.equal(await readFile(path, 'utf8'), 'export const num = 42')
  assert.equal(
    (await app.post('/run', { prompt: 'stale', session: 'main', revision: 0 })).status,
    409,
  )
  assert.equal(
    (await app.post('/command', { line: '/fork branch', session: 'main', revision: 1 })).status,
    200,
  )
  assert.equal(app.ctx.sessions.history('branch').length, 1)
  assert.equal(
    (
      await app.post('/command', {
        line: '/undo',
        session: 'branch',
        revision: 1,
        changeId: app.ctx.history.list()[0]!.id,
      })
    ).status,
    200,
  )
  assert.equal(await readFile(path, 'utf8'), 'export const num = 41')
})

test('a stale tab cannot run a task or undo an unseen change', async () => {
  await using app = await open(process.cwd(), {
    async complete() {
      throw Error('unexpected request')
    },
  })
  assert.equal(
    (await app.post('/command', { line: '/new next', session: 'main', revision: 0 })).status,
    200,
  )
  assert.equal((await app.post('/run', { prompt: 'x', session: 'main', revision: 0 })).status, 409)
  assert.equal(
    (await app.post('/command', { line: '/undo', session: 'main', revision: 0 })).status,
    409,
  )
  assert.equal(
    (await app.post('/command', { line: '/undo', session: 'next', revision: 0, changeId: 10 }))
      .status,
    409,
  )
  await assert.rejects(app.ctx.history.undo(10), /History changed/)
})

test(
  'cancelling during approval denies writes and releases the task lock',
  { timeout: 8000 },
  async () => {
    await using dir = await mkdtempDisposable(join(tmpdir(), 'aicode-cancel-'))
    const path = join(dir.path, 'work.ts')
    await writeFile(path, 'original')
    await using app = await open(dir.path, {
      async complete() {
        return {
          content: '',
          calls: [
            {
              id: 'write',
              name: 'edit',
              arguments: JSON.stringify({ path: 'work.ts', old: 'original', new: 'unexpected' }),
            },
          ],
        }
      },
    })
    const read = await app.post('/run', { prompt: 'update', session: 'main', revision: 0 })
    const reader = read.body!.pipeThrough(new TextDecoderStream()).getReader()
    let stream = ''
    while (!stream.includes('"approval"')) {
      const { value, done } = await reader.read()
      assert.equal(done, false)
      stream += value
    }
    assert.equal(
      (await app.post('/command', { line: '/new wrong', session: 'main', revision: 0 })).status,
      409,
    )
    await reader.cancel()
    for (let i = 0; i < 60; i++) {
      if (!(await (await app.post('/state')).json()).busy) break
      await new Promise((resolve) => setTimeout(resolve, 15))
    }
    assert.doesNotMatch(stream, /"type":"done"/)
    assert.equal(await readFile(path, 'utf8'), 'original')
    assert.equal(
      (await app.post('/command', { line: '/new next', session: 'main', revision: 0 })).status,
      200,
    )
    assert.equal(app.ctx.sessions.history('main').length, 0)
  },
)

test('closing a streaming response stops the underlying model', { timeout: 8000 }, async () => {
  const running = Promise.withResolvers<void>()
  const stopped = Promise.withResolvers<void>()
  await using app = await open(process.cwd(), {
    async complete({ signal }) {
      return new Promise((_, reject) => {
        signal.addEventListener(
          'abort',
          () => {
            stopped.resolve()
            reject(signal.reason)
          },
          { once: true },
        )
        running.resolve()
      })
    },
  })
  const response = await app.post('/run', { prompt: 'long task', session: 'main', revision: 0 })
  await running.promise
  await response.body!.cancel()
  await stopped.promise
})

test('web masks split provider keys in streaming, completed responses and session history', async (t) => {
  const old = process.env.AICODE_API_KEY
  const secret = 'mock-key-' + crypto.randomUUID()
  process.env.AICODE_API_KEY = secret
  t.after(() => {
    if (old === undefined) delete process.env.AICODE_API_KEY
    else process.env.AICODE_API_KEY = old
  })
  await using app = await open(process.cwd(), {
    async complete({ onText }) {
      onText('received ' + secret.slice(0, 11))
      onText(secret.slice(11))
      return { content: 'received ' + secret, calls: [] }
    },
  })
  const reply = await (
    await app.post('/run', { prompt: 'hello', session: 'main', revision: 0 })
  ).text()
  assert.ok(!reply.includes(secret))
  const events = reply
    .trim()
    .split('\n')
    .map((row) => JSON.parse(row))
  assert.equal(
    events
      .filter((e) => e.type === 'text')
      .map((e) => e.text)
      .join(''),
    'received [redacted]',
  )
  assert.equal(events.at(-1).answer, 'received [redacted]')
  const state = await (await app.post('/state')).json()
  assert.equal(state.turns[0].answer, 'received [redacted]')
})
