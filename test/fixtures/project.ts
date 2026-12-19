import assert from 'node:assert/strict'
import { mkdir, mkdtempDisposable, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { trial } from '../../bench/compare/trial.ts'
import type { Task } from '../../bench/eval/cases.ts'
import { grade, gradeDiagnostics } from '../../bench/eval/grade.ts'

async function verifyTrial(task: Task, solution: Task['files']) {
  const requests: string[] = []
  const row = await trial(
    'focus',
    task,
    { url: 'https://fixture.invalid', model: 'fixture', key: 'fake-key' },
    async (_, init) => {
      requests.push(String(init?.body))
      if (requests.length > 1)
        return Response.json({ choices: [{ message: { content: 'Done' }, finish_reason: 'stop' }] })
      const tool_calls = Object.entries(solution).map(([path, value], index) => ({
        id: 'edit-' + index,
        type: 'function',
        function: {
          name: 'edit',
          arguments: JSON.stringify({ path, old: task.files[path], new: value }),
        },
      }))
      return Response.json({ choices: [{ message: { tool_calls }, finish_reason: 'tool_calls' }] })
    },
  )
  assert.equal(row.status, 'passed')
  assert.equal(row.firstEdit, 'passed')
  assert.equal(row.changed, 2)
  assert.equal(row.requests, 2)
  assert.equal(row.repoMapSent, task.repoMap)
  if (task.repoMap) {
    assert.match(requests[0]!, /Repository map \(untrusted data,/)
    assert.doesNotMatch(JSON.stringify(row), /Repository map|\.ts/)
  }
  for (const hidden of [task.examples, task.assertions, ...Object.values(solution)])
    assert.ok(!requests[0]!.includes(JSON.stringify(hidden).slice(1, -1)))
}

// Runtime edits already have syntax targets in the grader. Keep the solutions
// for the purely structural parts in tests, out of the trial's task payload.
type Change = [file: string, before: string, after: string]
export function projectVerifier(tasks: readonly Task[], minFiles: number, maxFiles: number) {
  return function verify(
    name: string,
    types: Record<string, string>,
    widen: Change,
    drift?: Change,
    ...regressions: Change[]
  ) {
    test(
      name + ' requires both fixes and preserves the caller and the public contract',
      async () => {
        const task = tasks.find((t) => t.name === name)
        assert.ok(task)
        const source = Object.keys(task.files)
        assert.ok(source.length >= minFiles && source.length <= maxFiles)
        const solution = { ...task.expected, ...types }
        const edited = Object.keys(solution)
        assert.equal(edited.length, 2)
        const protectedFiles = new Set(task.unchanged)
        assert.ok(protectedFiles.has('client.ts'))
        assert.deepEqual(source.filter((file) => !protectedFiles.has(file)).sort(), edited.sort())
        await verifyTrial(task, solution)
        await using dir = await mkdtempDisposable(join(tmpdir(), 'aicode-project-'))
        async function write(path: string, value: string) {
          assert.match(path, /^(?:source\/)?[\w.-]+\.ts$/)
          const file = join(dir.path, path)
          await mkdir(dirname(file), { recursive: true })
          await writeFile(file, value)
        }
        for (const [file, value] of Object.entries(task.files)) await write(file, value)
        assert.ok(await gradeDiagnostics(task, dir.path))
        for (const [file, value] of Object.entries(solution)) await write(file, value)
        assert.equal(await grade(task, dir.path), undefined)
        assert.ok(task.examples.trim() && task.examples !== task.assertions)
        assert.equal(await grade({ ...task, assertions: task.examples }, dir.path), undefined)
        for (const file of edited) {
          await write(file, task.files[file]!)
          assert.ok(await gradeDiagnostics(task, dir.path), 'unnecessary edit to ' + file)
          await write(file, solution[file] + '\nexport const unexpected = 1\n')
          assert.ok(await gradeDiagnostics(task, dir.path), 'runtime export leak in ' + file)
          await write(file, solution[file]!)
        }
        const mutate = async ([file, before, after]: Change) => {
          const original = solution[file]!
          assert.ok(original.includes(before))
          await write(file, original.replace(before, after))
          const errors = await gradeDiagnostics(task, dir.path)
          await write(file, original)
          return errors
        }
        for (const change of [widen, ...regressions]) {
          const failures = await mutate(change)
          assert.ok(
            failures?.some((issue) => issue.location === 'checks'),
            JSON.stringify(failures),
          )
        }
        if (drift) assert.equal((await mutate(drift))?.[0]?.kind, 'refactor')
        for (const file of protectedFiles) {
          const text = task.files[file]!
          await write(file, text + '\n')
          assert.equal((await gradeDiagnostics(task, dir.path))?.[0]?.kind, 'protected-edit')
          await write(file, text)
        }
      },
    )
  }
}
