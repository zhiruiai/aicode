import { z } from 'zod'
import type { ToolCall, Usage, ToolSpec } from '../../contracts.ts'
import { toolArgs } from '../../shared.ts'
import type { Exchange } from '../context.ts'
import type { Outcome } from '../tools.ts'
import { maskCredentials } from '../redaction.ts'
import { blocked } from '../workspace/files.ts'

const safe = (s: string) => maskCredentials(s) === s
const name = z
  .string()
  .regex(/^[\w-]{1,64}$/)
  .refine(safe)
const model = z
  .string()
  .regex(/^[\w][\w.:/-]{0,159}$/)
  .refine(safe)
export const recordedPath = z
  .string()
  .max(256)
  .regex(/^[\p{L}\p{N}_.@() /-]+$/u)
  .refine(safe)
  .refine((path) => path.split('/').every((part) => !!part && part !== '.' && !blocked(part)))
const tokens = z.int().min(0).max(1e12)
const usageRecord = z
  .strictObject({
    input: tokens,
    output: tokens,
    cached: tokens,
    estimated: z.boolean(),
    model: model.optional(),
  })
  .refine((usage) => usage.cached <= usage.input)
const operation = z.strictObject({
  step: z.int().positive(),
  name,
  path: recordedPath.optional(),
  ok: z.boolean(),
  access: z.enum(['read', 'write', 'exec']).optional(),
  size: z.int().nonnegative(),
  promptEnd: z.int().nonnegative(),
})
export type Operation = z.infer<typeof operation>
export const maxPairs = 2048

// Each store retains the same prefix of whole batches. Pair numbers start at one.
export function pairCounter() {
  let count = 0
  return (calls: readonly ToolCall[]) => {
    const first = count + 1
    count += calls.length
    return count <= maxPairs ? first : undefined
  }
}

const details = z.strictObject({
  operations: z.array(operation).min(1).max(maxPairs).optional(),
  usage: usageRecord.optional(),
})
export type Details = z.infer<typeof details>
export type Archive = Exchange & Details
const fields = z.strictObject({ prompt: z.string(), answer: z.string(), ...details.shape })
export const archiveRecord = fields.refine((row) => {
  let step = 0,
    end = 0,
    count = 0
  for (const op of row.operations ?? []) {
    if (op.step < step || op.promptEnd < end || op.promptEnd > row.prompt.length) return false
    if (op.step !== step) count = 0
    else if (op.promptEnd !== end) return false
    if (++count > 32 || (op.path !== undefined && (!op.ok || !files.has(op.name)))) return false
    step = op.step
    end = op.promptEnd
  }
  return true
})
const files = new Set(['read', 'list', 'search', 'edit', 'write', 'code', 'rename'])

export function operationPath(call: ToolCall, mask: (value: string) => string) {
  if (!files.has(call.name)) return
  const path = toolArgs(call)?.path
  if (typeof path !== 'string' || /^[\\/]/.test(path)) return
  const value = recordedPath.safeParse(
    path
      .split(/[\\/]+/)
      .filter((part) => part && part !== '.')
      .join('/'),
  )
  if (!value.success || mask(path) !== path || mask(value.data) !== value.data) return
  return value.data
}

// Pair calls with outcomes by position. IDs can be reused between model steps.
// Never persist command lines, edited text, raw output or private reasoning.
export function recording(mask: (s: string) => string, modelName?: string) {
  const operations: Operation[] = []
  const nextPair = pairCounter()
  let lastPrompt: string | undefined
  let promptEnd = 0
  return {
    batch(
      step: number,
      prompt: string,
      calls: readonly ToolCall[],
      results: readonly Outcome[],
      tools: readonly ToolSpec[],
    ) {
      if (nextPair(calls) === undefined) return
      if (prompt !== lastPrompt) {
        promptEnd = mask(prompt).length
        lastPrompt = prompt
      }
      for (const [index, result] of results.entries()) {
        const call = calls[index]!
        const label =
          tools.some((t) => t.name === call.name) &&
          name.safeParse(call.name).success &&
          mask(call.name) === call.name
            ? call.name
            : 'unavailable'
        const pair: Operation = {
          step,
          name: label,
          ok: result.ok,
          size: result.content.length,
          promptEnd,
        }
        if (result.access) pair.access = result.access
        const path = result.ok && label === call.name && operationPath(call, mask)
        if (path) pair.path = path
        operations.push(pair)
      }
    },
    finish({ usage, estimated }: { usage: Usage; estimated: boolean }): Details {
      const out: Details = {}
      if (operations.length) out.operations = operations
      const parsed = usageRecord.safeParse({ ...usage, estimated })
      if (parsed.success) {
        out.usage = parsed.data
        if (modelName && model.safeParse(modelName).success && mask(modelName) === modelName)
          out.usage.model = modelName
      }
      return out
    },
  }
}

export interface ToolNode {
  kind: 'call' | 'result'
  step: number
  name: string
  pair: number
  path?: string
  ok?: boolean
  size?: number
}
export function nodes(pairs: readonly Operation[]) {
  const nodes: ToolNode[] = []
  for (let i = 0; i < pairs.length;) {
    let end = i + 1
    while (pairs[end]?.step === pairs[i]!.step) end++
    for (const kind of ['call', 'result'] as const) {
      for (let j = i; j < end; j++) {
        const { step, name, path, ok, size } = pairs[j]!
        nodes.push({
          step,
          kind,
          name,
          pair: j + 1,
          ...(kind === 'call' ? (path ? { path } : {}) : { ok, size }),
        })
      }
    }
    i = end
  }
  return nodes
}
