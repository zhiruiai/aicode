import { mkdir, mkdtempDisposable, readFile, readdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import * as local from '../../src/index.ts'
import {
  codeLib,
  grade,
  gradeDiagnostics,
  taskPrompt,
  type GradeDiagnostic,
} from '../eval/grade.ts'
import { limit } from '../eval/runner.ts'
import type { Task } from '../eval/cases.ts'
import { broker, type Target } from './broker.ts'
import { metrics } from './metrics.ts'
import { pi } from './pi.ts'
import { maxOutput, svgName, type ReferenceOptions } from './options.ts'

const timeoutMs = 240000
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
  pluginFocus = false,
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
    // Native write only creates files. Keep per-path review for all permitted operations.
    selectTool: opts.svg || opts.allowCreate ? undefined : (name) => name !== 'write',
    learn: false,
    steps: opts.maxRequests ?? limit,
    timeoutMs,
    maxOutput,
    checkCode: opts.isolated && sdk === local ? 'isolated' : !opts.svg,
    codeLib: opts.codeLib,
    focus: pluginFocus ? undefined : agent === 'focus' && opts.sharedFocus ? 'shared' : focus,
    plugins,
    ...(map && { repoMap: true }),
    async approveFile(change) {
      const path = change.path.replace(/^\.\//, '')
      if (opts.svg) return svgName.test(path)
      return opts.paths.includes(path) && (change.kind === 'edit' || !!opts.allowCreate)
    },
  })
  try {
    stats?.attach(app)
    const result = await app.agent.run(opts.prompt, { signal: opts.signal })
    opts.onAnswer?.(result.answer)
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
  options: {
    observePiFirstEdit?: boolean
    pluginFocus?: boolean
    sharedFocus?: boolean
    /** Local review only. Keep submitted source out of trial records. */
    onSubmission?: (sample: {
      first?: Task['files']
      final: Task['files']
      answer?: string
    }) => void | Promise<void>
  } = {},
) {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'aicode-compare-'))
  const root = join(dir.path, 'project')
  const home = join(dir.path, 'home')
  await mkdir(home)
  const paths = Object.keys(task.files)
  await populate(root, task.files)
  if (!(await grade(task, root))) throw Error('Unmodified task must fail: ' + task.name)
  const signal = AbortSignal.timeout(timeoutMs)
  const watchPi = agent === 'pi' && options.observePiFirstEdit
  const first: { request: number | null; snapshot?: Snapshot } = { request: null }
  async function capture(request: number, state?: Snapshot) {
    if (!request || first.snapshot) return
    const current = state ?? (await snapshot(root, task.files))
    if (watchPi && !current.changed && !current.invalid) return
    first.snapshot = current
    first.request = request
  }
  // Pi has no SDK batch receipts. Its next dispatch follows the previous batch,
  // and the broker has already counted this request, including retries.
  let setupMs: number | undefined
  let answer: string | undefined
  await using service = await broker(target, signal, send, {
    async beforeRequest(index) {
      if (index === 0) setupMs = Math.round(performance.now() - started)
      else if (watchPi) await capture(index)
    },
  })
  const opts = {
    root,
    home,
    paths,
    repoMap: task.repoMap,
    sharedFocus: options.sharedFocus,
    onAnswer(text: string) {
      answer = text
    },
    codeLib,
    isolated: true,
    prompt: taskPrompt(task),
    model: target.model,
    maxRequests: service.maxRequests,
    signal,
    url: service.url,
    token: service.token,
  }
  const started = performance.now()
  let completed = false
  const observations = metrics(
    () => capture(service.stats.requests),
    task.repoMap,
    () => {
      // The broker includes retries. Tag the actual metered response, not an SDK step.
      const usage = service.usageByRequest.at(-1)
      if (usage) usage.probeOnlyAfterEdit = true
    },
  )
  let failure: unknown
  try {
    completed = await execute(agent, opts, observations, plugins, options.pluginFocus)
  } catch (error) {
    if (!service.stats.requests) throw error
    failure = error
  }
  const ms = Math.round(performance.now() - started)
  const timedOut = signal.aborted
  const stats = service.stats
  const inlineDelivery =
    !stats.answered && completed && !timedOut && !stats.denied && observations.delivered(answer)
  const answered = stats.answered || inlineDelivery
  if (!stats.requests)
    throw Error('No model requests. Check ' + agent + ' installation and configuration.')
  const final = await snapshot(root, task.files)
  // All earlier batches were inspected at dispatch. A normal exit or a rejected
  // next request closes the last one. An interrupted write has no such boundary.
  if (watchPi && !timedOut && (completed || stats.denied)) await capture(stats.requests, final)
  const { changed, invalid, files } = final
  // The code may already be correct when the agent runs out of replies.
  // Never score a possibly interrupted write or feed hidden checks back.
  const errors = timedOut || invalid ? undefined : await gradeDiagnostics(task, root)
  const finalCode = timedOut ? null : invalid ? 'files' : errors ? 'assertions' : 'passed'
  let status: 'files' | 'agent' | 'assertions' | 'passed'
  let diagnostics: Diagnostic[] | undefined
  if (invalid && !timedOut) {
    status = 'files'
    diagnostics = [{ location: 'workspace', kind: invalid, count: 1 }]
  } else if (!finalCode || !completed || !answered || stats.denied) {
    status = 'agent'
    const kind = stats.denied ? 'request-limit' : !completed ? 'incomplete' : 'unanswered'
    diagnostics = [{ location: 'agent', kind, count: 1 }]
  } else {
    diagnostics = errors
    status = finalCode
  }
  const observed = observations.report(failure, completed, answered, stats.denied)
  let firstEdit: 'passed' | 'assertions' | 'files' | null = null
  const initial = first.snapshot
  if (initial) {
    if (initial.invalid) firstEdit = 'files'
    else if (
      finalCode &&
      finalCode !== 'files' &&
      paths.every((name) => initial.files[name] === files[name])
    ) {
      // A byte-identical final submission already has a hidden verdict.
      firstEdit = finalCode
    } else {
      const separate = join(dir.path, 'first-edit')
      await populate(separate, initial.files)
      firstEdit = (await gradeDiagnostics(task, separate)) ? 'assertions' : 'passed'
    }
  }
  if (options.onSubmission && !timedOut && !invalid) {
    const changes = (sample: Snapshot) =>
      Object.fromEntries(
        Object.entries(sample.files).filter(([name, text]) => text !== task.files[name]),
      )
    await options.onSubmission({
      ...(initial && !initial.invalid && { first: changes(initial) }),
      final: changes(final),
      ...(inlineDelivery && { answer }),
    })
  }
  return {
    agent,
    task: task.name,
    status,
    finalCode,
    ...(diagnostics && { diagnostics }),
    ms,
    ...(setupMs !== undefined && { setupMs }),
    changed,
    ...stats,
    ...(inlineDelivery && { answered, inlineDelivery: true as const, wireAnswered: false }),
    ...(service.usageByRequest.length && { usageByRequest: service.usageByRequest }),
    ...observed,
    ...(watchPi && !completed && !stats.denied && { incomplete: 'client' as const }),
    ...(timedOut && { incomplete: 'timeout' as const }),
    ...((observed || watchPi) && { firstEdit, firstEditRequest: first.request }),
  }
}
