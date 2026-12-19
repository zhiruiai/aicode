import { realpathSync } from 'node:fs'
import type { Plugin } from '../../core/index.ts'

export interface TypeCaseReport {
  phase: 'baseline' | 'revision' | 'recheck'
  passed: number
  total: number
  failed: readonly string[]
  reason?: string
}

export type AlternativeResult = 'also-passed' | 'fixes-failure'

declare module 'cordis' {
  interface Events {
    'code/cases'(result: TypeCaseReport, signal: AbortSignal): void
    'code/check'(errors: readonly string[], signal: AbortSignal): void
    'code/probe'(
      result: { passed: boolean; recheck: boolean; observation?: true; cached?: true },
      signal: AbortSignal,
    ): void
    'code/alternative'(outcome: AlternativeResult, signal: AbortSignal): void
    'code/renamed'(paths: readonly string[], signal: AbortSignal): void
  }
}

export function codeIntelligence(
  root: string,
  {
    verify = false,
    repoMap = false,
    testFirst = false,
    contracts = [],
  }: {
    verify?: boolean
    repoMap?: boolean
    testFirst?: boolean
    contracts?: readonly string[]
  } = {},
): Plugin {
  return {
    name: 'code',
    inject: repoMap ? ['tools', 'window'] : ['tools'],
    async apply(ctx) {
      const base = realpathSync.native(root)
      const { default: ts } = await import('typescript').catch((cause) => {
        throw new Error('The code plugin requires the optional typescript package', { cause })
      })
      const { project, contractFiles } = await import('./project.ts')
      const p = project(ts, base, await contractFiles(base, contracts))
      ctx.effect(() => () => p.service.dispose())
      const checking = testFirst || verify || contracts.length > 0
      const { registerTools } = await import('./tools.ts')
      await registerTools(ctx, base, p, { repoMap, checking, testFirst })
    },
  }
}
