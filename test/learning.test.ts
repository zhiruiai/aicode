import assert from 'node:assert/strict'
import { test } from 'node:test'
import { boot } from '../src/core/index.ts'
import { database } from '../src/plugins/state.ts'
import { learning } from '../src/plugins/learning.ts'

test('verification advice adapts to evidence and never records arbitrary arguments', async (t) => {
  const app = await boot([database(), learning])
  t.after(app.fiber.dispose)
  const record = (args: string[], ok = true) =>
    app.emit(
      'tool/end',
      { name: 'run', id: 'x', arguments: JSON.stringify({ program: 'npm', args }) },
      { id: 'x', content: 'diagnostics', ok },
    )
  record(['test'])
  record(['test', '--token=secret'])
  record(['run', 'build'])
  record(['run', 'build'])
  assert.deepEqual(app.lessons.top(), ['npm run build', 'npm test'])
  record(['run', 'build'], false)
  assert.deepEqual(app.lessons.top(), ['npm test'])
  const notes: string[] = []
  app.emit('prompt/extend', notes, [{ name: 'run', description: '', parameters: {} }])
  assert.match(notes.join(''), /npm test/)
  assert.doesNotMatch(notes.join(''), /build|secret|diagnostics/)
  app.lessons.reset()
  assert.deepEqual(app.lessons.top(), [])
})

test('optional learning write failures cannot turn a successful command into a failure', async (t) => {
  const app = await boot([database(), learning])
  t.after(app.fiber.dispose)
  app.db.exec('PRAGMA query_only=ON')
  app.emit(
    'tool/end',
    { name: 'run', id: 'x', arguments: '{"program":"npm","args":["test"]}' },
    { id: 'x', content: 'exit 0', ok: true },
  )
  assert.deepEqual(app.lessons.top(), [])
})

test('fixed checks and general commands share success history without storing user data', async (t) => {
  const app = await boot([database(), learning])
  t.after(app.fiber.dispose)
  app.emit('verification/end', true, ['node', '--test'])
  app.emit('verification/end', true, ['node --test'])
  app.emit('verification/end', true, ['node', '--test', 'private'])
  assert.deepEqual(app.lessons.top(), ['node --test'])
  app.emit('verification/end', false, ['node', '--test'])
  assert.deepEqual(app.lessons.top(), [])
})
