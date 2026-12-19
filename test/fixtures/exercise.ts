import assert from 'node:assert/strict'
import { mkdtempDisposable, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import type { Task } from '../../bench/eval/cases.ts'
import { grade, gradeDiagnostics } from '../../bench/eval/grade.ts'

// Each mutation should still compile in the project. Only the unseen client
// should detect it, otherwise a clean project build could substitute for grading.
export function verifier(tasks: readonly Task[]) {
  return function verify(
    name: string,
    solution: Record<string, string>,
    mistake: Record<string, string>,
  ) {
    test(name + ' distinguishes a correct repair from a compiling regression', async () => {
      const job = tasks.find((task) => task.name === name)
      assert.ok(job)
      await using dir = await mkdtempDisposable(join(tmpdir(), 'aicode-exercise-'))
      const write = async (files: Record<string, string>) => {
        for (const [path, text] of Object.entries(files)) {
          assert.ok(Object.hasOwn(job.files, path))
          await writeFile(join(dir.path, path), text)
        }
      }
      await write(job.files)
      assert.ok(await grade(job, dir.path))
      await write(solution)
      assert.equal(await grade(job, dir.path), undefined)
      await write(mistake)
      const failures = await gradeDiagnostics(job, dir.path)
      assert.ok(
        failures?.length && failures.every((f) => f.location === 'checks'),
        JSON.stringify(failures),
      )
    })
  }
}
