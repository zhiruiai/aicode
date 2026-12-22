import { z } from 'zod'
import { clip } from '../../shared.ts'
import { resolvePath, snapshot } from '../workspace/files.ts'
import type { Recovery } from './store.ts'

export const milestones = z
  .array(z.int().min(1).max(8))
  .min(1)
  .max(8)
  .refine((points) => points.every((n, i) => !i || n > points[i - 1]!), 'Expected ordered stages')
export interface Plan {
  steps: readonly string[]
  done: number
  verify?: readonly number[]
}

export function nextStage(plan: Plan) {
  return plan.verify?.find((point) => point > plan.done)
}

// Replanning the remaining work cannot move a gate or rewrite an accepted
// prefix. Each crossing consumes one successful check, even across restarts.
export function accepts(previous: Plan | undefined, plan: Plan, fresh: boolean) {
  const { verify, done, steps } = plan
  if (!verify) return false
  if (verify.at(-1)! > steps.length) throw Error('Verification stage exceeds plan length')
  if (!previous?.verify) {
    if (done >= verify[0]!) throw Error('Declare verification stages before completing them')
    return false
  }
  if (previous.verify.join() !== verify.join()) throw Error('Keep the original verification stages')
  if (done < previous.done || previous.steps.slice(0, previous.done).some((s, i) => steps[i] !== s))
    throw Error('Only revise unfinished steps')
  const stage = nextStage(previous)
  if (!stage || done < stage) return false
  if (verify.some((n) => n > stage && n <= done)) throw Error('Accept one stage per project check')
  if (!fresh) throw Error('Stage ' + stage + ' needs a new passing project check after an edit')
  return true
}

// A model may have copied private source or tool output into any label. Store
// offsets into the masked user request or a closed vocabulary, never the label.
const phase = z.enum([
  'Inspect',
  'Design',
  'Implement',
  'Refactor',
  'Test',
  'Verify',
  'Review',
  'Document',
  'Report',
  '检查',
  '分析',
  '设计',
  '实现',
  '修复',
  '重构',
  '测试',
  '验证',
  '复核',
  '总结',
  'Step',
])
export const stage = z.union([phase, z.tuple([z.int().min(0).max(16000), z.int().min(1).max(96)])])

export function stages(steps: readonly string[], prompt: string) {
  return steps.map((label): z.output<typeof stage> => {
    const start = prompt.indexOf(label)
    if (start >= 0 && label.length <= 96) return [start, label.length]
    return phase.options.find((key) => label.toLowerCase().startsWith(key.toLowerCase())) ?? 'Step'
  })
}

export function restore({ stages, prompt, done, total, verify }: Recovery): Plan | undefined {
  if (!total || total > 8 || done > total) return
  const steps = Array.from({ length: total }, (_, i) => {
    const value = stages?.[i]
    if (Array.isArray(value)) {
      const [start, length] = value
      const label = prompt.slice(start, start + length)
      if (label.length === length && label.trim()) return label
    } else if (value && value !== 'Step') return value
    return 'Step ' + (i + 1)
  })
  return { steps, done, ...(verify && { verify }) }
}

// All consumers of agent/start share this inspection. Never restore file-edit
// authorizations or give the model a usable write version from the journal.
export async function inspect(root: string, data: Recovery, signal: AbortSignal) {
  const files: string[] = []
  const issues: string[] = []
  for (const [index, path] of data.paths.entries()) {
    try {
      const current = await snapshot(await resolvePath(root, path, signal), signal)
      files.push(path)
      const version = data.versions?.[index]
      if (!version) issues.push('Unconfirmed: ' + path)
      else if (version !== current.version) issues.push('Changed: ' + path)
    } catch (error) {
      signal.throwIfAborted()
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') issues.push('Missing: ' + path)
      // A rejected write may target a directory or a link. Keep it out of the
      // inspected files without making the whole draft impossible to resume.
      else if (data.versions?.[index] === null) issues.push('Unconfirmed: ' + path)
      else throw error
    }
  }
  const note = issues.length
    ? 'Reconcile prior progress before continuing. ' + clip(issues.join('; '), 1200)
    : files.length
      ? 'Recorded file contents still match: ' + files.length
      : ''
  return { files, note, stale: !!issues.length || data.incomplete }
}
