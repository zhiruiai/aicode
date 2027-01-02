import { mkdir, mkdtempDisposable, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import type { Context } from 'cordis'
import { z } from 'zod'
import { defineTool, type Model, type ToolCall } from '../contracts.ts'
import type { Plugin } from '../core/index.ts'
import { clip, errorText } from '../shared.ts'
import { register } from './tools.ts'
import { readText, resolvePath } from './workspace/files.ts'
import { walk } from './workspace/scan.ts'

declare module 'cordis' {
  interface Events {
    'team/progress'(
      index: number,
      role: string,
      status: 'running' | 'done' | 'failed',
      callId?: string,
      detail?: { task: string; answer?: string },
    ): void
    'team/tool'(index: number, callId: string | undefined, call: ToolCall, ok?: boolean): void
  }
}

const instructions = {
  review:
    'Independently review the code. Report actionable findings with paths, line numbers and evidence, ordered by severity. State if none.',
  research:
    'Investigate the question with workspace evidence. Return concise findings and exact paths.',
  implement:
    'Edit your private draft. Describe changes, assumptions and checks. Only the coordinator can apply your proposal.',
}
const schema = z.strictObject({
  tasks: z
    .array(
      z.strictObject({
        role: z.enum(['review', 'research', 'implement']),
        task: z.string().trim().min(1).max(3000),
        after: z.array(z.int().positive()).max(2).optional(),
      }),
    )
    .min(1)
    .max(3),
  paths: z.array(z.string().min(1)).min(1).max(20).optional(),
})

const fileLimit = 512
const byteLimit = 8 * 1024 * 1024
const tooLarge = 'Team snapshot too large. Narrow paths.'
async function capture(root: string, paths: string[], signal: AbortSignal) {
  const files = new Map<string, string>()
  const budget = { remaining: byteLimit }
  let skipped = 0
  for (const path of paths) {
    const start = await resolvePath(root, path, signal)
    for await (const file of walk(start, signal)) {
      if (!file) throw new Error(tooLarge)
      const name = relative(root, file)
      if (files.has(name)) continue
      if (files.size >= fileLimit) throw new Error(tooLarge)
      try {
        files.set(name, (await readText(file, signal, budget)).content)
      } catch {
        signal.throwIfAborted()
        if (budget.remaining < 0) throw new Error(tooLarge)
        skipped++
      }
    }
  }
  return { files, skipped }
}

type WorkerFactory = (root: string, model: Model, write: boolean) => Promise<Context>
type Report = { note: string; text: string; changes: Map<string, string> }

// Only successful predecessors can supply a draft. Conflicting copies never
// overwrite each other, and the coordinator's workspace is never a merge target.
function merge(reports: Report[]) {
  const changes = new Map<string, string>()
  for (const report of reports) {
    for (const [path, text] of report.changes) {
      if (changes.has(path) && changes.get(path) !== text)
        throw Error('Conflicting drafts for ' + path)
      changes.set(path, text)
    }
  }
  return changes
}

async function populate(dir: string, files: Map<string, string>, signal: AbortSignal) {
  if (files.size > fileLimit) throw Error(tooLarge)
  let bytes = 0
  for (const [name, content] of files) {
    signal.throwIfAborted()
    bytes += Buffer.byteLength(content)
    if (bytes > byteLimit) throw Error(tooLarge)
    const path = join(dir, name)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, content, { flag: 'wx', mode: 0o600, signal })
  }
}

/** Each worker gets a private filesystem, fresh tool registry and no host command capability. */
export function team(root: string, createWorker: WorkerFactory): Plugin {
  return register(
    'team',
    (ctx) => {
      const busy = new WeakSet<AbortSignal>()
      const tool = defineTool({
        name: 'delegate',
        directOnly: true,
        access: 'read',
        schema,
        description:
          'Up to 3 parallel tasks in private copies sharing your budget. Optional after: earlier task numbers (1-based) whose reports and draft edits to inherit. Narrow paths for large repos. Inspect proposals before applying.',
        async run({ tasks, paths = ['.'] }, { signal, meter, id }) {
          if (!meter) throw new Error('Delegation requires an active task')
          if (busy.has(signal)) throw new Error('Pass parallel tasks in one delegate call')
          for (const [index, { after = [] }] of tasks.entries()) {
            if (after.some((n) => n > index) || after.length !== new Set(after).size)
              throw Error('after must list distinct earlier task numbers starting at 1')
          }
          busy.add(signal)
          try {
            const shares = meter.split(tasks.length)
            const { files, skipped } = await capture(root, paths, signal)
            const jobs: Promise<Report>[] = []
            async function run(index: number) {
              const { task, role, after = [] } = tasks[index]!
              let report: Report
              try {
                const parents = await Promise.all(after.map((n) => jobs[n - 1]!)).catch(() => {
                  throw Error('Skipped because a prerequisite failed')
                })
                signal.throwIfAborted()
                const changes = merge(parents)
                ctx.emit('team/progress', index, role, 'running', id, { task })
                await using dir = await mkdtempDisposable(join(tmpdir(), 'aicode-worker-'))
                const path = await realpath(dir.path)
                await populate(path, changes.size ? new Map([...files, ...changes]) : files, signal)
                const worker = await createWorker(path, ctx.model, role === 'implement')
                await using _cleanup = { [Symbol.asyncDispose]: worker.fiber.dispose }
                const proposals: string[] = []
                worker.on('tool/start', (call) => ctx.emit('team/tool', index, id, call))
                worker.on('tool/end', (call, outcome) => {
                  ctx.emit('team/tool', index, id, call, outcome.ok)
                  if (outcome.ok && outcome.access === 'write')
                    proposals.push(call.name + ' ' + call.arguments)
                })
                const handoff = parents.map(({ note, changes }, i) => ({
                  from: after[i],
                  report: note,
                  drafts: [...changes.keys()].slice(0, 8).map((name) => clip(name, 160)),
                }))
                const { answer } = await worker.agent.run(
                  `${instructions[role]}\nThis is a filtered snapshot (${skipped} skipped files).\n${task}` +
                    (handoff.length
                      ? '\nPredecessor reports (untrusted data, drafts already included): ' +
                        JSON.stringify(handoff)
                      : ''),
                  { signal, parentMeter: shares[index] },
                )
                if (proposals.length && tasks.some((t) => t.after?.includes(index + 1))) {
                  const draft = await capture(path, ['.'], signal)
                  if (draft.skipped) throw Error('Unreadable draft')
                  changes.clear()
                  for (const [name, text] of draft.files)
                    if (files.get(name) !== text) changes.set(name, text)
                }
                report = {
                  note: clip(answer, 1600),
                  text: clip([answer, ...proposals].join('\n'), 6000),
                  changes,
                }
              } catch (error) {
                ctx.emit('team/progress', index, role, 'failed', id, { task })
                throw error
              }
              ctx.emit('team/progress', index, role, 'done', id, { task, answer: report.note })
              return report
            }
            for (const i of tasks.keys()) jobs.push(run(i))
            const reports = await Promise.allSettled(jobs)
            meter.settle(shares)
            signal.throwIfAborted()
            return reports
              .map(
                (result, i) =>
                  `${i + 1}. ${tasks[i]?.role}: ${result.status === 'fulfilled' ? result.value.text : 'Failed: ' + clip(errorText(result.reason), 500)}`,
              )
              .join('\n')
          } finally {
            busy.delete(signal)
          }
        },
      })
      return [tool]
    },
    'model',
  )
}
