import { realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import type { Plugin } from '../../core/index.ts'
import type { Project } from './project.ts'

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
    'code/edited'(signal: AbortSignal, files: number): void
    'code/probe'(
      result: { passed: boolean; recheck: boolean; observation?: true; cached?: true },
      signal: AbortSignal,
      loadedFiles?: number,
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
    codeLib,
  }: {
    verify?: boolean | 'isolated'
    repoMap?: boolean
    testFirst?: boolean
    contracts?: readonly string[]
    codeLib?: string
  } = {},
): Plugin {
  return {
    name: 'code',
    inject: repoMap ? ['tools', 'window'] : ['tools'],
    async apply(ctx) {
      const base = realpathSync.native(root)
      const require = createRequire(import.meta.url)
      let compiler: string
      try {
        compiler = require.resolve('typescript')
      } catch (cause) {
        throw new Error('The code plugin requires the optional typescript package', { cause })
      }
      const { project, contractFiles } = await import('./project.ts')
      // Pin contracts before any writes, but only start TypeScript on first use.
      const pinned = await contractFiles(base, contracts)
      let active: Project | undefined
      function getProject() {
        ctx.fiber.assertRunning()
        return (active ??= project(require(compiler), base, pinned, codeLib, verify === 'isolated'))
      }
      ctx.effect(() => () => active?.service.dispose())
      const { registerTools } = await import('./tools.ts')
      const checking = testFirst || !!verify || pinned.size > 0
      const workspace = { root: base, contracts: pinned, getProject }
      await registerTools(ctx, workspace, { repoMap, checking, testFirst })
    },
  }
}
