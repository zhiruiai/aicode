import assert from 'node:assert/strict'
import { mkdir, mkdtempDisposable, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createHarness, verification } from '../src/index.ts'

test('a missing verifier blocks completion but only a failed check retires the strategy', async (t) => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'aicode-verify-'))
  const cwd = join(dir.path, 'checks')
  const argv = ['node', '--test']
  let n = 0
  const app = await createHarness({
    root: dir.path,
    write: true,
    plugins: [verification(cwd, argv)],
    model: {
      async complete({ messages }) {
        if (messages.at(-1)?.role === 'tool') return { content: 'ok', calls: [] }
        const args = JSON.stringify({ path: 'change' + ++n, content: 'test' })
        return { content: '', calls: [{ name: 'write', id: 'w', arguments: args }] }
      },
    },
  })
  t.after(app.fiber.dispose)
  for (let i = 0; i < 3; i++) {
    const signal = new AbortController().signal
    app.emit('verification/end', true, ['npm', 'run', 'lint'], signal)
    app.emit('verification/end', true, argv, signal)
    app.emit('agent/finish', signal, true)
  }
  await assert.rejects(app.agent.run('missing cwd'), /ENOENT/)
  assert.ok(app.lessons.top().includes('node --test'))
  assert.equal(app.evolution.list()[0]?.status, 'active')
  await mkdir(cwd)
  await writeFile(join(cwd, 'failing.test.mjs'), 'throw Error("test failure")')
  await assert.rejects(app.agent.run('test failure'), /Verification failed: exit 1/)
  assert.ok(!app.lessons.top().includes('node --test'))
  assert.equal(app.evolution.list()[0]?.status, 'retired')
  await writeFile(join(cwd, 'failing.test.mjs'), 'export {}')
  assert.equal((await app.agent.run('repair')).answer, 'ok')
  assert.ok(app.lessons.top().includes('node --test'))
})
