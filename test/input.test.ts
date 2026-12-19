import { test } from 'node:test'
import { PassThrough, Readable } from 'node:stream'
import { once } from 'node:events'
import assert from 'node:assert/strict'
import { piped } from '../src/cli/input.ts'
import { plain } from '../src/cli/plain.ts'
import { interactive, createHarness } from '../src/index.ts'

test('a partial pipe supports cancellation, enforces a byte cap and decodes split UTF-8', async () => {
  const cancel = new AbortController()
  const parts = [...Buffer.from('测试')].map((byte) => Buffer.from([byte]))
  assert.equal(await piped(Readable.from(parts), cancel.signal), '测试')
  await assert.rejects(
    piped(Readable.from([Buffer.alloc(1024 * 1024 + 1)]), cancel.signal),
    /1 MiB/,
  )
  const stream = new PassThrough()
  const result = piped(stream, cancel.signal)
  stream.write('open')
  cancel.abort()
  await assert.rejects(result, { name: 'AbortError' })
  assert.equal(stream.destroyed, true)
})

test('plain interactive mode asks before launching arbitrary commands', async (t) => {
  const input = new PassThrough()
  const output = new PassThrough()
  const ui = plain(input, output)
  const app = await createHarness({
    model: {
      async complete() {
        throw Error('no model')
      },
    },
    plugins: [interactive()],
  })
  t.after(app.fiber.dispose)
  const next = once(output, 'data')
  const requested = Promise.withResolvers<void>()
  const finished = Promise.withResolvers<boolean>()
  const job = ui.run(app, new AbortController().signal, async (_, __, signal) => {
    const approval = ui.approveCommand(['npm', 'test'], signal)
    requested.resolve()
    finished.resolve(await approval)
  })
  await next
  input.write('task\n')
  await requested.promise
  input.write('\n')
  assert.equal(await finished.promise, false)
  input.end()
  await job
})
