import { mkdir, mkdtempDisposable, readFile, readdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import * as local from '../../src/index.ts'
import { grade, gradeDiagnostics, type GradeDiagnostic } from '../eval/grade.ts'
import { limit } from '../eval/runner.ts'
import type { Task } from '../eval/cases.ts'
import { broker, type Target } from './broker.ts'
import { metrics } from './metrics.ts'
import { pi } from './pi.ts'
import { maxOutput, svgName, type ReferenceOptions } from './options.ts'

export const agents = [
  'baseline',
  'baseline-focus',
  'aicode',
  'focus',
  'pi',
  'freehand',
  'dsh',
] as const
type Agent = (typeof agents)[number]
const versions = [9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21].map(
  (minor) => '0.2.0-rc.' + minor,
)
type FileFailure = 'file-set' | 'symlink' | 'unreadable' | 'oversized' | 'suppression'
type Diagnostic =
  | GradeDiagnostic
  | {
      location: 'workspace' | 'agent'
      kind: FileFailure | 'request-limit' | 'incomplete' | 'unanswered'
      code?: never
      count: number
    }

export async function sdkFor(agent: Agent): Promise<typeof local> {
  if (agent !== 'baseline' && agent !== 'baseline-focus') return local
  const entry = process.env.COMPARE_BASE
  if (!entry) throw Error('Set COMPARE_BASE to a compiled baseline SDK entry')
  // Focus first shipped in rc.10. Keep the earliest supported release as the default.
  const supported = agent === 'baseline-focus' ? versions.slice(1) : versions
  const expected = process.env.COMPARE_BASE_VERSION ?? supported[0]!
  if (!supported.includes(expected))
    throw Error('COMPARE_BASE_VERSION must be one of ' + supported.join(', '))
  const sdk = await import(pathToFileURL(entry).href).catch(() => {
    throw Error('Could not load the COMPARE_BASE SDK')
  })
  if (sdk.version !== expected) throw Error('Expected ' + expected + ' baseline')
  return sdk
}

export async function execute(
  agent: Agent,
  opts: ReferenceOptions,
  stats?: ReturnType<typeof metrics>,
  plugins?: readonly local.Plugin[],
) {
  if (agent === 'pi') return pi(opts)
  if (agent === 'freehand' || agent === 'dsh') {
    const { reference } = await import('./references.ts')
    return reference(agent, opts)
  }
  const sdk = await sdkFor(agent)
  const focus = agent === 'focus' || agent === 'baseline-focus'
  // The repository map entered the focused SDK in rc.20.
  const map =
    focus &&
    opts.repoMap &&
    !opts.svg &&
    (agent === 'focus' || Number(sdk.version.split('-rc.')[1]) >= 20)
  const model = sdk.modelFromEnv({
    AICODE_PROVIDER: 'custom',
    AICODE_API_KEY: opts.token,
    AICODE_BASE_URL: opts.url,
    AICODE_MODEL: opts.model,
  })
  const app = await sdk.createHarness({
    root: opts.root,
    model: stats ? stats.observe(model) : model,
    write: true,
    learn: false,
    steps: limit,
    maxOutput,
    checkCode: !opts.svg,
    focus,
    plugins,
    ...(map && { repoMap: true }),
    async approveFile(change) {
      if (opts.svg) return svgName.test(change.path.replace(/^\.\//, ''))
      return change.kind === 'edit' && opts.paths.includes(change.path)
    },
  })
  try {
    stats?.attach(app)
    const result = await app.agent.run(opts.prompt, { signal: opts.signal })
    return !!result.answer.trim()
  } finally {
    await app.fiber.dispose()
  }
}

async function populate(root: string, files: Task['files']) {
  for (const [name, content] of Object.entries(files)) {
    if (!/^(?:source\/)?[\w.-]+\.ts$/.test(name)) throw Error('Unexpected fixture name')
    const file = join(root, name)
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, content)
  }
}

interface Snapshot {
  files: Task['files']
  changed: number
  invalid?: FileFailure
}

// Apply the same workspace checks to both checkpoints. No grader or hidden
// assertion runs in the agent's tool batch.
async function snapshot(root: string, files: Task['files']): Promise<Snapshot> {
  const captured: Snapshot = { files: {}, changed: 0 }
  const entries = await readdir(root, { withFileTypes: true, recursive: true }).catch(
    () => undefined,
  )
  if (!entries) return { ...captured, invalid: 'unreadable' }
  if (entries.some((e) => e.isSymbolicLink())) return { ...captured, invalid: 'symlink' }
  const paths = Object.keys(files)
  const expected = new Set(paths.map((name) => join(root, name)))
  for (const entry of entries) {
    if (entry.isDirectory()) continue
    if (!entry.isFile() || !expected.delete(join(entry.parentPath, entry.name)))
      return { ...captured, invalid: 'file-set' }
  }
  if (expected.size) return { ...captured, invalid: 'file-set' }
  const contents = await Promise.all(
    paths.map((name) => readFile(join(root, name), 'utf8').catch(() => undefined)),
  )
  for (const [index, name] of paths.entries()) {
    const value = contents[index]
    if (value === undefined) return { ...captured, invalid: 'unreadable' }
    if (value.length > 1024 * 1024) return { ...captured, invalid: 'oversized' }
    captured.files[name] = value
    if (value !== files[name]) {
      captured.changed++
      if (/@ts-(?:nocheck|ignore|expect-error)/.test(value)) captured.invalid = 'suppression'
    }
  }
  return captured
}

export async function trial(
  agent: Agent,
  task: Task,
  target: Target,
  send?: typeof fetch,
  plugins?: readonly local.Plugin[],
) {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'aicode-compare-'))
  const root = join(dir.path, 'project')
  const home = join(dir.path, 'home')
  await mkdir(home)
  const paths = Object.keys(task.files)
  await populate(root, task.files)
  if (!(await grade(task, root))) throw Error('Unmodified task must fail: ' + task.name)
  const signal = AbortSignal.timeout(240000)
  await using service = await broker(target, signal, send)
  const opts = {
    root,
    home,
    paths,
    repoMap: task.repoMap,
    prompt:
      task.prompt + ' Edit only existing files. TypeScript strict mode. No external dependencies.',
    model: target.model,
    signal,
    url: service.url,
    token: service.token,
  }
  const started = performance.now()
  let completed = false
  const first: { request: number | null; snapshot?: Snapshot } = { request: null }
  const observations = metrics(async () => {
    // The broker's dispatch count includes retries. Capture before the SDK
    // proceeds to another batch, but score only after the timer stops.
    const request = service.stats.requests
    first.snapshot = await snapshot(root, task.files)
    first.request = request
  }, task.repoMap)
  let failure: unknown
  try {
    completed = await execute(agent, opts, observations, plugins)
  } catch (error) {
    if (!service.stats.requests) throw error
    failure = error
  }
  const ms = Math.round(performance.now() - started)
  const timedOut = signal.aborted && !completed
  const stats = service.stats
  if (!stats.requests)
    throw Error('No model requests. Check ' + agent + ' installation and configuration.')
  const { changed, invalid, files } = await snapshot(root, task.files)
  let status: 'files' | 'agent' | 'assertions' | 'passed'
  let diagnostics: Diagnostic[] | undefined
  if (invalid) {
    status = 'files'
    diagnostics = [{ location: 'workspace', kind: invalid, count: 1 }]
  } else if (!completed || !stats.answered || stats.denied) {
    status = 'agent'
    const kind = stats.denied ? 'request-limit' : !completed ? 'incomplete' : 'unanswered'
    diagnostics = [{ location: 'agent', kind, count: 1 }]
  } else {
    diagnostics = await gradeDiagnostics(task, root)
    status = diagnostics ? 'assertions' : 'passed'
  }
  const observed = observations.report(failure, completed, stats.answered, stats.denied)
  let firstEdit: 'passed' | 'assertions' | 'files' | null = null
  const initial = first.snapshot
  if (initial) {
    if (initial.invalid) firstEdit = 'files'
    else if (
      (status === 'passed' || status === 'assertions') &&
      paths.every((name) => initial.files[name] === files[name])
    ) {
      // A byte-identical final submission already has a hidden verdict.
      firstEdit = status
    } else {
      const separate = join(dir.path, 'first-edit')
      await populate(separate, initial.files)
      firstEdit = (await gradeDiagnostics(task, separate)) ? 'assertions' : 'passed'
    }
  }
  return {
    agent,
    task: task.name,
    status,
    ...(diagnostics && { diagnostics }),
    ms,
    changed,
    ...stats,
    ...(service.usageByRequest.length && { usageByRequest: service.usageByRequest }),
    ...observed,
    ...(timedOut && { incomplete: 'timeout' as const }),
    ...(observed && { firstEdit, firstEditRequest: first.request }),
  }
}
