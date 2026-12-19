import { parseArgs } from 'node:util'
import { modelFromEnv, modelInfo, version } from '../src/index.ts'
import { original, projects } from './eval/cases.ts'
import { refactor } from './eval/refactor.ts'
import { runSuite } from './eval/runner.ts'

const { values } = parseArgs({
  options: {
    task: { type: 'string' },
    suite: { type: 'string' },
    repeat: { type: 'string', default: '1' },
    list: { type: 'boolean' },
    contracts: { type: 'boolean' },
    'test-first': { type: 'boolean' },
    'max-requests': { type: 'string' },
    'max-tokens': { type: 'string' },
  },
})
// Keep historical --suite all scores comparable across versions.
const suites = { original, projects, all: [...original, ...projects], refactor }
const catalog = [...suites.all, ...refactor]
if (values.task && values.suite) throw Error('Choose --task or --suite')
const suite = values.suite ?? 'original'
const tasks = values.task
  ? catalog.filter((t) => t.name === values.task)
  : Object.hasOwn(suites, suite)
    ? suites[suite as keyof typeof suites]
    : []
if (!tasks.length) throw Error('Use --list, --task NAME or --suite original|projects|all|refactor')
if (values.list) {
  console.log((values.suite || values.task ? tasks : catalog).map((t) => t.name).join('\n'))
  process.exit(0)
}
const summary = await runSuite(
  tasks,
  {
    repeat: Number(values.repeat),
    contracts: values.contracts,
    testFirst: values['test-first'],
    maxRequests: values['max-requests'] === undefined ? undefined : Number(values['max-requests']),
    maxTokens: values['max-tokens'] === undefined ? undefined : Number(values['max-tokens']),
  },
  (transport) => modelFromEnv(process.env, transport),
  (result) => {
    console.log(JSON.stringify({ version, ...modelInfo(), ...result }))
  },
)
console.log(JSON.stringify(summary))
if (summary.passed !== summary.total) process.exitCode = 1
