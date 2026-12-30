import { z } from 'zod'
import type { ToolSpec } from '../contracts.ts'
import type { Plugin } from '../core/index.ts'

declare module 'cordis' {
  interface Context {
    rsi: true
  }
  interface Events {
    'rsi/rule'(signal: AbortSignal, step: number, index: number): void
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
])
const condition = z.tuple([counter, z.enum(['=', '>=', '<=']), z.int().min(0).max(1000)])
// Ordered, bounded decision program. No calls, evaluation of source text or I/O.
const rule = z
  .strictObject({
    when: z.array(condition).min(1).max(4),
    prefer: z.enum(['edit', 'code', 'read']).optional(),
    deferProbe: z.literal(true).optional(),
    hint: advice.min(1).max(200).optional(),
  })
  .refine((r) => r.prefer || r.deferProbe || r.hint)

// A revision can narrow the tool set, never grant access or change budgets.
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
export function rsi(input: RsiRevision): Plugin {
  return workflow(rsiRevision.parse(input))
}

function workflow({
  focus,
  progress,
  prompt,
  omit,
  program,
}: z.output<typeof rsiRevision>): Plugin {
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
      if (!progress && !program.length) return
      const blank = (files = 0) => ({
        files,
        probes: 0,
        isolated: 0,
        verified: 0,
        errors: 0,
        editErrors: 0,
        probeStep: 0,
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
        // Never delay a follow-up to a failed assertion or an inference-only observation.
        state.probeStep = result.passed && !result.observation ? -1 : 0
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
      if (program.length) {
        // A snapshot can be replaced by a smaller or answer-only one before dispatch.
        const applied = new WeakMap<readonly ToolSpec[], { step: number; index: number }>()
        ctx.on('agent/context', (_, signal, _tokens, tools) => {
          const rule = tools && applied.get(tools)
          if (rule) ctx.emit('rsi/rule', signal, rule.step, rule.index)
        })
        ctx.on('code/check', (errors, signal) => {
          current(signal).errors = errors.length
        })
        ctx.on('agent/batch', (signal, step, calls, results) => {
          const state = current(signal)
          state.editErrors = calls.filter(
            (call, i) => call.name === 'edit' && !results[i]?.ok,
          ).length
          if (state.probeStep === -1) state.probeStep = step
        })
        ctx.on('context/tools', (signal, tools, request, hint) => {
          const state = { ...current(signal), ...request }
          const index = program.findIndex(({ when }) =>
            when.every(([key, op, n]) =>
              op === '=' ? state[key] === n : op === '>=' ? state[key] >= n : state[key] <= n,
            ),
          )
          const action = program[index]
          if (!action) return
          if (action.hint) hint('\nOptional workflow advice (data): ' + JSON.stringify(action.hint))
          // One request only. Keep navigation, automatic checks and the dispatch registry intact.
          const defer =
            action.deferProbe &&
            state.left > 2 &&
            !state.errors &&
            !state.editErrors &&
            tools.some((t) => t.name === 'edit') &&
            state.probeStep > 0 &&
            state.probeStep + 1 === state.step
          if (!defer && !action.prefer) return
          const specs = tools.map((t) =>
            defer && t.name === 'code' ? (ctx.bail('code/navigation', t) ?? t) : t,
          )
          const first = specs.findIndex((t) => t.name === action.prefer)
          if (first > 0) specs.unshift(...specs.splice(first, 1))
          if (specs.every((tool, i) => tool === tools[i])) return
          applied.set(specs, { step: state.step, index })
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
