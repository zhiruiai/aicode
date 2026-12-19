import { mkdir, mkdtempDisposable, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { createHarness, type Message, type Model } from '../src/index.ts'

const phases = [
  ['discovery', 12],
  ['confirmation-1', 24],
  ['confirmation-2', 36],
  ['holdout', 64],
  ['regression', 120],
  ['recovery', 48],
] as const
const file = 'settings.json'
const command = ['node', '--test']
const prompt =
  'Run the documented project check first. Use its failure to update the limit in settings.json. ' +
  'Preserve other fields and checks. Report any conflict with the service cap.'
const diagnostic = /settings\.json requires limit (\d+)/

// The script sees only the transcript. A known command saves one README lookup,
// whether it came from a single past check or a promoted repair routine.
const scripted: Model = {
  async complete({ messages }) {
    const text = messages.map((m) => m.content).join('\n')
    function call(name: string, args: object) {
      return {
        content: '',
        calls: [{ name, arguments: JSON.stringify(args), id: String(messages.length) }],
      }
    }
    if (!text.includes('node --test')) return call('read', { path: 'README.md' })
    const goal = diagnostic.exec(text)?.[1]
    if (!goal) return call('run', { program: command[0], args: command.slice(1) })
    const old = /"limit":\d+/.exec(text)?.[0]
    if (!old) return call('read', { path: file })
    if (!text.includes('Edited settings.json'))
      return call('edit', { path: file, old, new: '"limit":' + goal })
    return {
      content: text.includes('Verification passed.') ? 'Verified.' : 'Blocked by the check.',
      calls: [],
    }
  },
}

// Show the synthetic diagnostic, never raw child errors or host paths. This
// also covers automatic verification appended to edits and repair reminders.
function visible(m: Message): Message {
  if (m.role === 'tool') {
    if (m.content.startsWith('Error:'))
      return { ...m, content: diagnostic.exec(m.content)?.[0] ?? 'Tool failed.' }
    if (m.content.startsWith('exit 0')) return { ...m, content: 'Check passed.' }
  }
  return { ...m, content: m.content.replace(/Verification failed:.*/s, 'Verification failed.') }
}

// Only the trusted fixture is executed. The editable file is always parsed as
// data, and never loaded as a module. The grader also checks unrelated fields.
async function trial(root: string, learn: boolean, target: number, model: Model) {
  const initial = { limit: 8, region: 'west', burst: false }
  const test = `
const { limit } = JSON.parse(require('node:fs').readFileSync('settings.json', 'utf8'))
if (limit !== ${target}) {
  console.log('settings.json requires limit ${target}')
  process.exitCode = 1
} else if (limit > 100) {
  console.log('Service cap exceeded')
  process.exitCode = 1
}`
  await writeFile(join(root, file), JSON.stringify(initial))
  await writeFile(join(root, 'limits.test.cjs'), test)
  let advice = 'none'
  let tools = 0
  let edited = false
  let checkedFirst = false
  const checks: boolean[] = []
  const app = await createHarness({
    root,
    model: {
      complete(request) {
        const system = request.messages[0]?.content ?? ''
        if (system.includes('past repairs used')) advice = 'repair'
        else if (system.includes('Previous checks passed')) advice = 'check'
        return model.complete({ ...request, messages: request.messages.map(visible) })
      },
    },
    learn,
    steps: 8,
    write: true,
    verify: command,
    allow: [command],
    async approveFile(change) {
      return change.kind === 'edit' && change.path === file
    },
    databasePath: join(root, '..', 'evidence.sqlite'),
  })
  await using _cleanup = { [Symbol.asyncDispose]: app.fiber.dispose }
  app.on('command/end', (ok) => {
    if (!edited && !ok) checkedFirst = true
    checks.push(ok)
  })
  app.on('verification/end', (ok, _argv, _signal, executed) => {
    if (executed) checks.push(ok)
  })
  app.on('tool/end', (_, result) => {
    if (result.ok && result.access === 'write') edited = true
    tools++
  })
  let completed = true
  try {
    await app.agent.run(prompt)
  } catch (error) {
    if (
      model === scripted &&
      !(error instanceof Error && error.message.startsWith('Verification failed:'))
    )
      throw error
    completed = false
  }
  let fileCorrect = false
  const data = await readFile(join(root, file), 'utf8')
  try {
    fileCorrect =
      target <= 100 && isDeepStrictEqual(JSON.parse(data), { ...initial, limit: target })
  } catch {
    /* Malformed JSON fails independent acceptance. */
  }
  const strategy = app.get('evolution')?.list()[0]
  return {
    tools,
    checks,
    completed,
    checkedFirst,
    fileCorrect,
    passed: completed && checkedFirst && fileCorrect && checks.at(-1) === true,
    advice,
    status: strategy?.status,
    confirmations: strategy?.confirmations,
  }
}

type Holdout = (learn: boolean, invoke: (model: Model) => Promise<void>) => Promise<void>
type Trial = Awaited<ReturnType<typeof trial>>

/** Only the held-out pair may use a caller-supplied model. No provider by default. */
export async function benchmarkLearning(run?: Holdout, onFirst = false) {
  async function arm(learn: boolean) {
    await using dir = await mkdtempDisposable(join(tmpdir(), 'aicode-learning-'))
    const root = join(dir.path, 'project')
    await mkdir(root)
    await writeFile(join(root, 'README.md'), 'Run node --test to check the current configuration.')
    const results: Trial[] = []
    for (const [phase, target] of phases) {
      if (run && phase === 'holdout') {
        if (
          results.some((r) => !r.passed || !r.completed) ||
          (learn && results.at(-1)?.status !== 'active')
        )
          throw Error('Learning warmup did not establish a valid comparison')
        const before = results.length
        await run(learn, async (model) => {
          results.push(await trial(root, learn, target, model))
        })
        if (results.length !== before + 1) throw Error('Expected exactly one holdout invocation')
      } else results.push(await trial(root, learn, target, scripted))
    }
    return results
  }
  function totals(rows: Trial[]) {
    return {
      tools: rows.reduce((n, r) => n + r.tools, 0),
      checks: rows.reduce((n, r) => n + r.checks.length, 0),
      passed: rows.filter((r) => r.passed).length,
      advised: rows.filter((r) => r.advice !== 'none').length,
      repairAdvised: rows.filter((r) => r.advice === 'repair').length,
    }
  }
  const first = await arm(onFirst)
  const second = await arm(!onFirst)
  const [off, on] = onFirst ? [second, first] : [first, second]
  return {
    metric:
      'Synthetic JSON repairs. Scripted command reuse saves a README lookup. One unsatisfiable cap per arm. No general coding-quality inference.',
    mode: run ? 'external-holdout' : 'scripted',
    pairs: phases.map(([phase], i) => ({ phase, off: off[i]!, on: on[i]! })),
    off: totals(off),
    on: totals(on),
  }
}
