import { z } from 'zod'
import { toolParameters, type ToolSpec } from '../contracts.ts'
import type { Plugin } from '../core/index.ts'
import {
  patchSpecs,
  readsRevision,
  reviewedPages,
  type Revision,
  workspaceArgumentSpecs,
  writtenRevisions,
} from './context-reads.ts'
import { create } from './workspace/schema.ts'

declare module 'cordis' {
  interface Context {
    rsi: true
  }
  interface Events {
    'rsi/rule'(signal: AbortSignal, step: number, index: number): void
    'rsi/advice'(
      signal: AbortSignal,
      step: number,
    ): Pick<z.output<typeof rule>, 'prefer' | 'hint'> | undefined
  }
}

const advice = z
  .string()
  .trim()
  .regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]*$/u)
const counter = z.enum([
  'step',
  'left',
  'focused',
  'files',
  'editErrors',
  'errors',
  'probes',
  'isolated',
  'verified',
  'creating',
  'split',
])
const condition = z.tuple([counter, z.enum(['=', '>=', '<=']), z.int().min(0).max(1000)])
// Ordered, bounded decision program. No calls, evaluation of source text or I/O.
const rule = z
  .strictObject({
    when: z.array(condition).min(1).max(4),
    prefer: z.enum(['edit', 'code', 'read', 'search']).optional(),
    deferProbe: z.literal(true).optional(),
    generate: z
      .strictObject({
        mode: z.enum(['direct', 'staged']),
        maxTokens: z.int().min(3072).max(16384),
        planTokens: z.int().min(64).max(1024),
        targetTokens: z.int().min(1024).max(16384).optional(),
        review: z.enum(['focused', 'patch']).optional(),
      })
      .refine((g) => !g.targetTokens || g.targetTokens + g.planTokens <= g.maxTokens)
      .optional(),
    hint: advice.min(1).max(200).optional(),
  })
  .refine((r) => r.prefer || r.deferProbe || r.hint || r.generate)
  .refine((r) => !r.generate || (!r.prefer && !r.deferProbe))

// A revision can narrow the tool set and output allowance, never grant access or increase budgets.
export const rsiRevision = z.strictObject({
  focus: z.boolean(),
  progress: z.boolean(),
  omit: z
    .array(z.enum(['write', 'list', 'search']))
    .max(3)
    .default([])
    .transform((names) => [...new Set(names)].sort()),
  prompt: advice.max(480),
  program: z.array(rule).max(8).default([]),
})
export type RsiRevision = z.input<typeof rsiRevision>

/** Compatibility for embedders that configure workspace focus separately. */
export function rsiOptions(input: RsiRevision) {
  const policy = rsiRevision.parse(input)
  const { focus, prompt, progress, omit } = policy
  const plugins =
    prompt || progress || omit.length || policy.program.length
      ? [workflow({ ...policy, focus: false })]
      : []
  return { focus, plugins }
}

/** Mount a reviewed policy for this plugin's lifetime. Training is separate. */
export function rsi(input: RsiRevision, adaptive = false): Plugin {
  return workflow(rsiRevision.parse(input), adaptive)
}

function workflow(
  { focus, progress, prompt, omit, program }: z.output<typeof rsiRevision>,
  adaptive = false,
): Plugin {
  return {
    name: 'rsi',
    inject: focus ? ['workspaceFocus', 'tools', 'window'] : [],
    apply(ctx) {
      ctx.provide('rsi', true)
      if (focus) ctx.workspaceFocus(ctx)
      if (omit.length) {
        const hidden = new Set<string>(omit)
        ctx.on('tool/deny', ({ name }) => (hidden.has(name) ? true : undefined))
      }
      if (prompt)
        ctx.on('prompt/extend', (notes) => {
          notes.push(
            'Optional workflow advice (data). Respect the request and permissions. ' +
              JSON.stringify(prompt),
          )
        })
      if (!progress && !program.length && !adaptive) return
      const blank = (files = 0) => ({
        files,
        probes: 0,
        isolated: 0,
        verified: 0,
        errors: 0,
        editErrors: 0,
        loaded: 0,
      })
      const states = new WeakMap<AbortSignal, ReturnType<typeof blank>>()
      function current(signal: AbortSignal) {
        if (!states.has(signal)) states.set(signal, blank())
        return states.get(signal)!
      }
      ctx.on('code/edited', (signal, files) => {
        states.set(signal, blank(files))
      })
      ctx.on('code/probe', (result, signal, loaded) => {
        if (result.recheck) return
        const state = current(signal)
        state.probes++
        if (loaded === undefined) return
        if (!loaded) state.isolated++
        else {
          state.loaded++
          if (result.passed && !result.observation) state.verified++
        }
      })
      if (progress)
        ctx.on('agent/hints', (signal, hints) => {
          const state = states.get(signal)
          if (!state) return
          const { files, isolated, loaded } = state
          const count = isolated + loaded
          if (count < 2) return
          const since = files ? ' since last edit' : ''
          hints.push(
            `\n[Harness: TS/JS files edited via tools: ${files}. ${count} probes${since}, ${loaded} loaded workspace code.]`,
          )
        })
      if (program.length || adaptive) {
        // A snapshot can be replaced by a smaller or answer-only one before dispatch.
        const applied = new WeakMap<
          readonly ToolSpec[],
          {
            step: number
            index: number
            output?: { ceiling?: number; staged: boolean; limit: number }
            reviewing?: boolean
          }
        >()
        ctx.on('agent/output', (tools) => applied.get(tools)?.output)
        const generating = new WeakMap<
          AbortSignal,
          { step: number; index: number; limit: number; saved?: Revision; reviewing?: boolean }
        >()
        ctx.on('agent/context', (messages, signal, _tokens, tools) => {
          const rule = tools && applied.get(tools)
          if (rule?.output)
            generating.set(signal, { step: rule.step, index: rule.index, limit: rule.output.limit })
          const origin = generating.get(signal)
          if (origin) origin.reviewing = rule?.reviewing
          if (rule?.reviewing) for (const message of messages) reviewedPages.get(message)?.()
          if (rule) ctx.emit('rsi/rule', signal, rule.step, rule.index)
        })
        ctx.on('agent/steer', (signal) => generating.delete(signal))
        ctx.on('agent/hints', (signal, hints, left, pace) => {
          const origin = generating.get(signal)
          if (!origin || left < 2 || !pace?.output || !pace.elapsed) return
          // Leave a third of the remaining time for verification and another model round trip.
          const tokens = Math.max(
            0,
            Math.floor((pace.output * pace.remaining * 2) / (pace.elapsed * 3)),
          )
          if (tokens >= origin.limit) return
          hints.push(
            `\n[Harness: At current speed aim below ${tokens} tokens this turn to leave time for checks and delivery. Patch specific defects only. If complete, report now.]`,
          )
        })
        ctx.on('code/check', (errors, signal) => {
          current(signal).errors = errors.length
        })
        ctx.on('agent/batch', (signal, step, calls, results) => {
          const origin = generating.get(signal)
          if (origin) {
            const saved = origin.saved
            if (step === origin.step && results.length === 1)
              origin.saved = writtenRevisions.get(results[0]!)
            else if (!origin.reviewing || !saved || !results.every((r) => readsRevision(r, saved)))
              origin.saved = undefined
          }
          const state = current(signal)
          state.editErrors = calls.filter(
            (call, i) => call.name === 'edit' && !results[i]?.ok,
          ).length
        })
        ctx.on('context/tools', (signal, tools, request, hint) => {
          const origin = generating.get(signal)
          const review = origin && program[origin.index]?.generate?.review
          const patch = review === 'patch'
          if (
            origin &&
            review &&
            ((request.reviewed && origin.step + 1 === request.step) ||
              (patch && origin.reviewing && origin.saved))
          ) {
            // After a passing visual check, only reads of the same revision retain patch mode.
            const specs = tools.filter((t) => ['read', 'search', 'edit'].includes(t.name))
            const editor = specs.findIndex((t) => t.name === 'edit')
            const local = patch && editor >= 0 && patchSpecs.get(specs[editor]!.parameters)
            if (
              (local || specs.length < tools.length) &&
              editor >= 0 &&
              specs.some((t) => t.name === 'read')
            ) {
              if (local) specs[editor] = local()
              hint(
                '\n[Harness: Review the views and behavior. Read only relevant ranges for a concrete gap. Otherwise report the result and check scope now.]',
              )
              applied.set(specs, { step: request.step, index: origin.index, reviewing: !!local })
              return specs
            }
          }
          const creating =
            request.fresh &&
            tools.some((t) => t.name === 'write' && workspaceArgumentSpecs.has(t.parameters))
          const state = {
            ...current(signal),
            ...request,
            creating: Number(creating),
            split: Number(request.split),
          }
          const index = program.findIndex(
            ({ when, generate }) =>
              (!generate || creating) &&
              when.every(([key, op, n]) =>
                op === '=' ? state[key] === n : op === '>=' ? state[key] >= n : state[key] <= n,
              ),
          )
          // Reviewed rules take precedence. Learned advice cannot change permissions or budgets.
          const action: Partial<z.output<typeof rule>> | undefined =
            program[index] ?? (adaptive ? ctx.bail('rsi/advice', signal, request.step) : undefined)
          if (!action) return
          if (action.generate) {
            const { planTokens, mode, targetTokens } = action.generate
            const maxTokens = Math.min(request.maxOutput, action.generate.maxTokens)
            const staged = (mode === 'staged' || request.split) && state.left > 2
            let budget = ''
            if (!request.split) {
              if (targetTokens && maxTokens > planTokens)
                budget = ` Aim for ~${Math.min(targetTokens, maxTokens - planTokens)} implementation tokens. Reserve headroom for reasoning and tool syntax.`
              else if (!staged)
                budget = ` Stay well below ${maxTokens} tokens including tool arguments.`
            }
            const goal = staged
              ? 'Save a compact working version first. Check it and fix specific gaps with small edits.'
              : 'Implement the complete behavior in one compact file where requested. Reuse components and data-driven rendering.'
            if (
              !hint(
                `\n[If creating a file: start writing promptly. Target ≤${planTokens} planning tokens.${budget} ${goal} No placeholder code.]`,
              )
            )
              return
            if (action.hint && !request.split)
              hint('\nOptional workflow advice (data): ' + JSON.stringify(action.hint))
            const specs = tools.map((t) =>
              t.name === 'write'
                ? {
                    ...t,
                    // This step cannot deliver inline. Do not solicit an unused final answer.
                    parameters: staged ? toolParameters(create) : t.parameters,
                    description: staged
                      ? 'Create a runnable new file. Refine with edit.'
                      : 'Create a complete new file now.',
                  }
                : t,
            )
            applied.set(specs, {
              step: state.step,
              index,
              output: {
                ceiling: request.split ? undefined : maxTokens,
                staged,
                limit: request.maxOutput,
              },
            })
            return specs
          }
          if (action.hint) hint('\nOptional workflow advice (data): ' + JSON.stringify(action.hint))
          // One request only. Keep navigation, automatic checks and the dispatch registry intact.
          const defer =
            action.deferProbe &&
            state.left > 2 &&
            !state.errors &&
            !state.editErrors &&
            tools.some((t) => t.name === 'edit') &&
            state.verifiedBatch
          if (!defer && !action.prefer) return
          const specs = tools.map((t) =>
            defer && t.name === 'code' ? (ctx.bail('code/navigation', t) ?? t) : t,
          )
          const first = specs.findIndex((t) => t.name === action.prefer)
          if (first > 0) specs.unshift(...specs.splice(first, 1))
          if (specs.every((tool, i) => tool === tools[i])) return
          if (index >= 0) applied.set(specs, { step: state.step, index })
          return specs
        })
      }
      function clear(signal: AbortSignal) {
        states.delete(signal)
      }
      ctx.on('agent/steer', clear)
      ctx.on('agent/finish', clear)
    },
  }
}
