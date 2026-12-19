import type { Context } from 'cordis'
import { historyMask } from './redaction.ts'
import { alternativeLabel } from './terminal.ts'

export type Feedback =
  | { type: 'check'; name: string; ok: boolean; detail?: string; summary?: string }
  | { type: 'advice'; message: string }

// The same evidence and redaction drive the approval view and the activity log.
export function observeChecks(
  ctx: Context,
  mask: (text: string) => string,
  emit: (item: Feedback, tone: 'warn' | 'error' | 'success') => void,
) {
  const clean = historyMask(mask)
  const advice = (message: string, tone: 'success' | 'warn' = 'warn') =>
    emit({ type: 'advice', message }, tone)
  function check(name: string, ok: boolean, summary: string, detail?: string, advisory = false) {
    emit(
      { type: 'check', name, ok, summary: clean(summary), detail: detail && clean(detail) },
      ok ? 'success' : advisory ? 'warn' : 'error',
    )
  }
  ctx.on('code/cases', ({ phase, passed, total, failed, reason }) => {
    const label = { baseline: '初检', revision: '修订', recheck: '复查' }[phase]
    const name = '类型用例' + label + ' ' + passed + '/' + total
    const cases = failed.join('、')
    check(name, passed === total, cases ? name + ' · ' + cases : name, reason)
  })
  ctx.on('code/probe', ({ passed, recheck, observation, cached }) => {
    if (cached) return advice('已复用上次通过的类型断言', 'success')
    if (observation) return advice('仅推导类型，未验证断言')
    const name = recheck ? '模型示例复查' : '模型示例检查'
    check(name, passed, name + (passed ? '通过' : '未通过（仅供参考）'), undefined, true)
  })
  ctx.on('code/alternative', (outcome) => advice(alternativeLabel(outcome)))
  ctx.on('code/check', (errors) => {
    const summary = 'TS/JS 局部检查' + (errors.length ? '未通过' : '通过')
    check('TypeScript', !errors.length, summary, errors.join('\n'))
  })
  ctx.on('verification/end', (ok, _argv, _signal, executed, _verifier, detail) => {
    const status = ok ? '通过' : executed === false ? '未能完成' : '失败'
    check('项目验证', ok, '项目验证' + status, detail)
  })
}
