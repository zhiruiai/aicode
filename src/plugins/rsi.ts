import { z } from 'zod'
import type { Plugin } from '../core/index.ts'

declare module 'cordis' {
  interface Context {
    rsi: true
  }
}

// A revision can narrow the tool set, never grant access or change budgets.
export const rsiRevision = z.strictObject({
  focus: z.boolean(),
  progress: z.boolean(),
  omit: z
    .array(z.enum(['write', 'list', 'search']))
    .max(3)
    .default([])
    .transform((names) => [...new Set(names)].sort()),
  prompt: z
    .string()
    .trim()
    .max(480)
    .regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]*$/u),
})
export type RsiRevision = z.input<typeof rsiRevision>

/** Compatibility for embedders that configure workspace focus separately. */
export function rsiOptions(input: RsiRevision) {
  const policy = rsiRevision.parse(input)
  const { focus, prompt, progress, omit } = policy
  const plugins = prompt || progress || omit.length ? [workflow({ ...policy, focus: false })] : []
  return { focus, plugins }
}

/** Mount a reviewed policy for this plugin's lifetime. Training is separate. */
export function rsi(input: RsiRevision): Plugin {
  return workflow(rsiRevision.parse(input))
}

function workflow({ focus, progress, prompt, omit }: z.output<typeof rsiRevision>): Plugin {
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
      if (!progress) return
      // Count fresh explicit experiments only. Loading a file does not prove coverage.
      const states = new WeakMap<AbortSignal, { files: number; count: number; loaded: number }>()
      ctx.on('code/edited', (signal, files) => {
        states.set(signal, { files, count: 0, loaded: 0 })
      })
      ctx.on('code/probe', (_, signal, loadedFiles) => {
        if (loadedFiles === undefined) return
        const state = states.get(signal) ?? { files: 0, count: 0, loaded: 0 }
        state.count++
        if (loadedFiles) state.loaded++
        states.set(signal, state)
      })
      ctx.on('agent/hints', (signal, hints) => {
        const state = states.get(signal)
        if (!state || state.count < 2) return
        const { files, count, loaded } = state
        const since = files ? ' since last edit' : ''
        hints.push(
          `\n[Harness: TS/JS files edited via tools: ${files}. ${count} probes${since}, ${loaded} loaded workspace code.]`,
        )
      })
      function clear(signal: AbortSignal) {
        states.delete(signal)
      }
      ctx.on('agent/steer', clear)
      ctx.on('agent/finish', clear)
    },
  }
}
