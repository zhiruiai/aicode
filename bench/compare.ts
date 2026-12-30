import { parseArgs } from 'node:util'
import { corpus } from './compare/corpus.ts'
import { agents, trial } from './compare/trial.ts'

const { values } = parseArgs({
  options: {
    agent: { type: 'string' },
    task: { type: 'string' },
    repeat: { type: 'string', default: '1' },
    list: { type: 'boolean' },
    learning: { type: 'boolean' },
  },
})
if (values.learning && (values.agent !== undefined || values.task !== undefined || values.list))
  throw Error('Use --learning alone or with --repeat 1..3')
const tasks = values.learning ? [] : await corpus(process.env.COMPARE_FEST ?? '')
const selected = values.task ? tasks.filter((t) => t.name === values.task) : tasks
const run = agents.filter((agent) => values.agent?.split(',').includes(agent))
const repeat = Number(values.repeat)
if (values.list) {
  console.log(JSON.stringify({ agents, tasks: tasks.map((t) => t.name) }))
  process.exit(0)
}
if (!Number.isInteger(repeat) || repeat < 1 || repeat > 3) throw Error('Use --repeat 1..3')
if (
  !values.learning &&
  (!selected.length || !run.length || run.length !== values.agent!.split(',').length)
)
  throw Error('Use --agent aicode,pi,... and optional --task NAME --repeat 1..3')
const url = process.env.AICODE_BASE_URL
const model = process.env.AICODE_MODEL
const key = process.env.AICODE_API_KEY
if (!url || !model || !key || new URL(url).protocol !== 'https:')
  throw Error('Provide a custom HTTPS model endpoint, model ID and key')
const thinking = process.env.AICODE_THINKING || 'default'
const target = { url, model, key, thinking }
let failures = 0
for (let round = 1; round <= repeat; round++) {
  if (values.learning) {
    const { pairedLearning } = await import('./compare/learning.ts')
    for (const result of await pairedLearning(target, round % 2 === 0)) {
      console.log(JSON.stringify({ round, thinking, ...result }))
      if (!result.passed) failures++
    }
    continue
  }
  for (const task of selected)
    for (const agent of run) {
      const result = await trial(agent, task, target)
      console.log(JSON.stringify({ round, thinking, ...result }))
      if (result.status !== 'passed') failures++
    }
}
if (failures) process.exitCode = 1
