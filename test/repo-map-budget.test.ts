import assert from 'node:assert/strict'
import { mkdtempDisposable, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import ts from 'typescript'
import { estimate } from '../src/shared.ts'
import { mapNote, repositoryMap } from '../src/plugins/code/map.ts'
import { project } from '../src/plugins/code/project.ts'

async function mapped(t: TestContext, files: Record<string, string>) {
  const root = await mkdtempDisposable(join(tmpdir(), 'aicode-map-'))
  for (const [name, text] of Object.entries(files)) await writeFile(join(root.path, name), text)
  const p = project(ts, root.path)
  const signal = new AbortController().signal
  t.after(async () => {
    p.service.dispose()
    await root.remove()
  })
  await p.refresh(signal)
  return (query: string, budget = 1600, fallback = false) =>
    repositoryMap(p, signal, { query, budget, fallback, limit: 8 })
}

test('map matches complete long identifiers and marks a shortened label', async (t) => {
  const name = 'process' + 'Page'.repeat(35)
  const declarations = Array.from({ length: 2500 }, (_, i) => 'export const v' + i + ' = 0')
  const map = await mapped(t, {
    'lib.ts': [...declarations, 'export const ' + name + ' = 0'].join('\n'),
  })
  assert.match(map(name), /^lib\.ts L2501 process\w+…/)
  assert.match(map('v2499'), /^lib\.ts L2500 v2499\b/)
})

test('long import paths yield to a direct symbol match in a small map', async (t) => {
  const dep = '外'.repeat(60) + '.ts'
  const map = await mapped(t, {
    'api.ts': "import './" + dep + "'\nexport const loadTable = 1",
    [dep]: 'export {}',
  })
  assert.match(map('loadTable', 52), /^api\.ts L2 loadTable/)
})

test('automatic maps budget the complete escaped hint, including its label', async (t) => {
  const map = await mapped(
    t,
    Object.fromEntries(
      Array.from({ length: 8 }, (_, i) => [
        'a'.repeat(29) + i + '.ts',
        Array.from(
          { length: 6 },
          (_, j) => 'export function ' + ('output' + j).padEnd(48, '_') + '(name:string) {}',
        ).join('\n'),
      ]),
    ),
  )
  for (const budget of [120, 428, 600]) {
    const text = map('output', budget, true)
    assert.match(text, /output0/)
    assert.ok(estimate(mapNote(text)) <= budget)
    assert.ok(estimate(map('output', budget)) <= budget)
  }
})
