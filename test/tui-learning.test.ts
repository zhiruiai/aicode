import assert from 'node:assert/strict'
import { mkdtempDisposable, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createHarness, interactive } from '../src/index.ts'
import { skillTool } from '../src/plugins/extensions/skills.ts'
import { registerLearning } from '../src/plugins/tui/learning.ts'

const checks = ['npm run lint', 'npm test']
async function fixture(root = process.cwd(), learn = true) {
  const app = await createHarness({
    root,
    learn,
    model: {
      async complete() {
        throw Error('unexpected model request')
      },
    },
    plugins: [interactive()],
  })
  const state = { confirm: false, labels: [] as string[], selecting: () => {} }
  const unregister = registerLearning(
    app,
    {
      async select(title, options) {
        state.labels = [title, ...options]
        state.selecting()
        return state.confirm ? 1 : 0
      },
    },
    root,
  )
  function finish(commands = checks, failed = '') {
    const signal = new AbortController().signal
    for (const name of commands) app.emit('command/end', name !== failed, name.split(' '), signal)
    app.emit('agent/finish', signal, !failed)
  }
  return {
    app,
    state,
    finish,
    unregister,
    command: (arg = '') => app.dialog.command('/learn ' + arg),
    async [Symbol.asyncDispose]() {
      unregister()
      await app.fiber.dispose()
    },
  }
}

test('learning view reports only known project checks and shows how to enable learning', async () => {
  await using off = await fixture(undefined, false)
  assert.match(await off.command(), /--allow/)
  await using f = await fixture()
  f.finish()
  f.finish(['npm run build', 'npm test --token=secret'], 'npm run build')
  f.app.db.exec("INSERT INTO checks VALUES ('private command',1,1,1)")
  const result = await f.command()
  assert.match(result, /候选.*npm run lint.*npm test/)
  assert.match(result, /npm run build.*0\/1/)
  assert.doesNotMatch(result, /secret|private/)
  f.unregister()
  assert(!f.app.dialog.commands().includes('/learn'))
})

test('whole-strategy outcomes count tasks, keeping shared failures distinct from exact replays', async () => {
  await using f = await fixture()
  for (let i = 0; i < 4; i++) f.finish()
  f.finish(checks, 'npm test')
  assert.match(await f.command(), /已淘汰.*完整序列 4\/5 \(80%\)/)
  f.finish()
  assert.match(await f.command(), /已淘汰.*完整序列 5\/6 \(83%\)/)
  const other = ['npm run build', 'npm test']
  for (let i = 0; i < 3; i++) f.finish(other)
  f.finish(['npm test'], 'npm test')
  assert.match(await f.command(), /已淘汰.*npm run build.*完整序列 3\/3.*失败淘汰 1/)
})

test('rollback and forgetting need an explicit confirmation of a current snapshot', async () => {
  await using f = await fixture()
  for (let i = 0; i < 3; i++) f.finish()
  assert.match(await f.command('rollback'), /取消/)
  assert.match(f.state.labels[1]!, /取消/)
  assert.match(await f.command('forget'), /取消/)
  assert.match(await f.command(), /已启用.*npm run lint/)
  f.state.confirm = true
  const build = ['npm run build', 'npm test']
  f.state.selecting = () => {
    for (let i = 0; i < 3; i++) f.finish(build)
  }
  await assert.rejects(f.command('rollback'), /变化/)
  f.state.selecting = () => {}
  assert.match(await f.command(), /已启用.*npm run build/)
  assert.match(await f.command('rollback'), /回滚/)
  assert.match(await f.command(), /已启用.*npm run lint/)
  assert.match(await f.command('forget'), /已清空/)
  assert.deepEqual(f.app.evolution.list(), [])
  assert.deepEqual(f.app.lessons.list(), [])
})

test('only an approved active strategy becomes a reusable, private, create-only SKILL.md', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'aicode-learn-'))
  await using f = await fixture(dir.path)
  const file = join(dir.path, 'aicode-skills', 'verified-checks', 'SKILL.md')
  f.finish()
  await assert.rejects(f.command('export'), /尚无/)
  f.finish()
  f.finish([...checks, 'npm test --secret=private'])
  assert.match(await f.command('export'), /取消/)
  await assert.rejects(readFile(file), { code: 'ENOENT' })
  assert.match(f.state.labels.join(' '), /SKILL\.md/)
  f.state.confirm = true
  assert.match(await f.command('export'), /SKILL\.md/)
  const markdown = await readFile(file, 'utf8')
  assert.match(markdown, /npm run lint[\s\S]*npm test/)
  assert.match(markdown, /3\/3/)
  assert.doesNotMatch(markdown, /private|secret|aicode-learn-/)
  const skills = await skillTool([join(dir.path, 'aicode-skills')])
  const text = await skills.execute(
    { name: 'verified-checks' },
    { signal: new AbortController().signal },
  )
  assert.equal(text, markdown)
  f.finish()
  await assert.rejects(f.command('export'), /exist|覆盖/i)
  assert.equal(await readFile(file, 'utf8'), markdown)
})

test('a failed standalone check blocks stale strategy export before confirmation', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'aicode-learn-'))
  await using f = await fixture(dir.path)
  for (let i = 0; i < 3; i++) f.finish()
  f.app.emit('command/end', false, ['npm', 'test'], new AbortController().signal)
  f.state.confirm = true
  await assert.rejects(f.command('export'), /验证/)
  assert.deepEqual(f.state.labels, [])
})

test('the learning view, confirmation and exported skill distinguish a repair from a routine check', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'aicode-repair-ui-'))
  await using f = await fixture(dir.path)
  for (let i = 0; i < 3; i++) {
    const signal = new AbortController().signal
    f.app.emit('agent/open', signal, { prompt: 'private', attachments: false, mask: (s) => s })
    f.app.emit('verification/end', false, ['npm', 'test'], signal, true)
    for (const name of ['read', 'edit']) {
      f.app.emit(
        'tool/end',
        { id: name, name, arguments: '{}' },
        {
          id: name,
          ok: true,
          content: 'private',
          access: name === 'edit' ? 'write' : 'read',
        },
        signal,
      )
    }
    f.app.emit('verification/end', true, ['npm', 'test'], signal, true)
    f.app.emit('agent/finish', signal, true)
  }
  assert.match(await f.command(), /已启用.*npm test.*失败.*read.*edit.*复查/)
  f.state.confirm = true
  await f.command('export')
  assert.match(f.state.labels.join(' '), /npm test.*read.*edit/)
  const skill = await readFile(join(dir.path, 'aicode-skills/verified-checks/SKILL.md'), 'utf8')
  assert.match(skill, /若.*失败.*read.*edit.*重新执行.*npm test/)
  assert.doesNotMatch(skill, /private|aicode-repair-ui-/)
})
