import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempDisposable, mkdir, writeFile, symlink, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHarness, interactive } from '../src/index.ts'
import { terminalResources } from '../src/cli/resources.ts'
import { registerResources } from '../src/plugins/tui/resources.ts'
import { settings } from '../src/plugins/tui/settings.ts'
import type { Screen } from '../src/plugins/tui/screen.ts'
import type { TerminalUI } from '../src/plugins/tui/ui.ts'

test('project trust is scoped and revocable, only trusted data enters drafts and context', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'aicode-res-'))
  const root = join(dir.path, 'app')
  const other = join(dir.path, 'other')
  const account = join(dir.path, 'home')
  const prompts = join(root, '.aicode', 'prompts')
  await mkdir(prompts, { recursive: true })
  await mkdir(other)
  await writeFile(join(prompts, 'review.md'), '!do not execute $1 and $ARGUMENTS')
  await writeFile(join(root, 'AGENTS.md'), 'project guidance')
  const resources = await terminalResources(root, account)
  const app = await createHarness({
    root,
    model: {
      async complete() {
        throw Error()
      },
    },
    plugins: [interactive()],
  })
  let draft = ''
  let choice = 0
  const ui = {
    setDraft(value: string) {
      draft = value
    },
    async select() {
      return choice
    },
  } as unknown as TerminalUI
  const prefs = settings({ theme: 'mono' } as Screen, ui, resources.initial.preferences)
  const close = registerResources(app, ui, prefs, resources, () => AbortSignal.timeout(5000))
  const context = () => {
    const notes: string[] = []
    app.emit('prompt/extend', notes, [])
    return notes.join('')
  }
  try {
    assert.doesNotMatch(context(), /project guidance/)
    assert(!app.dialog.commands().includes('/review'))
    await app.dialog.command('/trust')
    assert.doesNotMatch(context(), /project guidance/)
    choice = 1
    await app.dialog.command('/trust')
    assert.match(context(), /project guidance/)
    assert.deepEqual(
      app.tools.specs().filter((t) => t.name === 'write' || t.name === 'run'),
      [],
    )
    assert.equal(resources.initial.trusted, true)
    assert.equal((await terminalResources(root, account)).initial.trusted, true)
    assert.equal((await terminalResources(other, account)).initial.trusted, false)
    await app.dialog.command('/review alpha beta')
    assert.match(draft, /\n!do not execute alpha and alpha beta/)
    await writeFile(join(prompts, 'review.md'), 'new version')
    await writeFile(join(prompts, 'help.md'), 'conflict')
    await assert.rejects(app.dialog.command('/reload'), /冲突/)
    await app.dialog.command('/review alpha beta')
    assert.match(draft, /do not execute/)
    choice = 2
    await app.dialog.command('/trust')
    assert(!app.dialog.commands().includes('/review'))
    assert.doesNotMatch(context(), /project guidance/)
    assert.equal(resources.initial.trusted, false)
    assert.equal((await terminalResources(root, account)).initial.trusted, false)
    await unlink(join(prompts, 'help.md'))
    await symlink(other, join(prompts, 'jump.md'), 'junction')
    choice = 1
    await assert.rejects(app.dialog.command('/trust'), /无效|链接/)
    assert.doesNotMatch(context(), /project guidance/)
  } finally {
    close()
    await app.fiber.dispose()
  }
})

test('reload updates explicit guidance, skills and preferences without keeping invalid changes', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'aicode-reload-'))
  const root = dir.path
  const file = join(root, 'config.json')
  const path = join(root, 'guide.md')
  const skill = join(root, 'SKILL.md')
  await writeFile(file, '{"profile":"classic"}')
  await writeFile(path, 'original')
  await writeFile(skill, '---\nname: demo\n---\nONE')
  const resources = await terminalResources(root, join(root, 'user'), file)
  const app = await createHarness({
    root,
    model: {
      async complete() {
        throw Error()
      },
    },
    instructions: ['guide.md'],
    extensions: { skills: [skill] },
    plugins: [interactive()],
  })
  let draft = ''
  const ui = {
    setDraft(value: string) {
      draft = value
    },
  } as TerminalUI
  const screen = { theme: 'mono' } as Screen
  const prefs = settings(screen, ui, resources.initial.preferences)
  const close = registerResources(app, ui, prefs, resources, () => AbortSignal.timeout(5000))
  try {
    const notes = () => {
      const data: string[] = []
      app.emit('prompt/extend', data, [])
      return data.join('')
    }
    await writeFile(file, '{"theme":"light","bindings":{"new":"ctrl+s"}}')
    await writeFile(path, 'updated')
    await assert.rejects(app.dialog.command('/reload'), /冲突/)
    assert.match(notes(), /original/)
    assert.equal(screen.theme, 'mono')
    await writeFile(file, '{"theme":"light","bindings":{"new":"f3"}}')
    await writeFile(skill, '---\nname: renamed\n---\nTWO')
    await app.dialog.command('/reload')
    assert.match(notes(), /updated/)
    assert.equal(screen.theme, 'light')
    assert.equal(prefs.lookup({ name: 'f3' }).action, 'new')
    const [result] = await app.tools.batch(
      [{ name: 'skill', arguments: '{}', id: 's' }],
      AbortSignal.timeout(3000),
    )
    assert.match(result!.content, /renamed/)
    await assert.rejects(app.dialog.command('/skill:demo'))
    await app.dialog.command('/skill:renamed audit')
    assert.match(draft, /renamed。\naudit$/)
    assert.doesNotMatch(draft, /TWO/)
    await resources.save(prefs.snapshot())
    assert.equal(
      (await terminalResources(root, join(root, 'user'))).initial.preferences.theme,
      'light',
    )
  } finally {
    close()
    await app.fiber.dispose()
  }
})
