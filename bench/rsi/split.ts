import { hash } from 'node:crypto'
import { contracts } from '../compare/contracts.ts'
import { exercises } from '../compare/exercises.ts'
import { generics } from '../compare/generics.ts'
import { navigation } from '../compare/navigation.ts'
import { projects } from '../compare/projects.ts'
import { utilities } from '../compare/utilities.ts'
import type { Task } from '../eval/cases.ts'
import { refactor } from '../eval/refactor.ts'

export { refactor }

const pool = [...exercises, ...utilities]
const training = ['bounded-flatten', 'path-params', 'domain-ids']
export const train: Task[] = training.map((id) => {
  const task = pool.find((t) => t.name === id)
  if (!task) throw Error(`Missing RSI training task ${id}`)
  return task
})

// Reserve earlier training and development tasks even when inactive in this run.
const excluded = new Set([
  ...training,
  'entry-record',
  'decode-record',
  'state-transitions',
  'deep-freeze',
  'required-keys',
])
// The other two generics already occur in navigation and projects.
const pilot = [
  ...navigation,
  ...generics.filter((t) => ['search-facets', 'report-columns'].includes(t.name)),
]
export const holdout: Task[] = [...pilot, ...projects, ...contracts, ...pool].filter(
  (t) => !excluded.has(t.name),
)

const tasks = [...train, ...refactor, ...holdout]
export function taskFingerprint({ prompt, files }: Task) {
  const sorted = Object.keys(files)
    .sort()
    .map((path) => [path, files[path]])
  return hash('sha256', JSON.stringify([prompt, sorted]))
}
const inputs = tasks.map(taskFingerprint)
if (pilot.length !== 6 || holdout.length !== 30) throw Error('Unexpected RSI split size')
if (
  new Set(tasks.map((t) => t.name)).size !== tasks.length ||
  new Set(inputs).size !== tasks.length
)
  throw Error('Duplicate RSI task name or input')
