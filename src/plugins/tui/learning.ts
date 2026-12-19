import type { Context } from 'cordis'
import { strategyOutcomes, type Strategy } from '../evolution.ts'
import { preferredStrategy, type CheckResult } from '../learning.ts'
import { commit } from '../workspace/files.ts'
import type { TerminalUI } from './ui.ts'

const labels = { active: '已启用', standby: '备用', candidate: '候选', retired: '已淘汰' }
function workflow({ checks, repair }: Strategy) {
  return repair
    ? `${checks[0]} 失败 → ${repair.inspect} 定位 → ${repair.change} 修改 → 复查`
    : checks.join(' → ')
}
function rate({ passes, failures }: { passes: number; failures: number }) {
  const total = passes + failures
  return `${passes}/${total} (${Math.round((100 * passes) / total)}%)`
}
function describe(s: Strategy) {
  const summary =
    `${labels[s.status]} · ${workflow(s)} · 完整序列 ${rate(strategyOutcomes(s))}` +
    ` · 后续验证 ${s.confirmations} · 失败淘汰 ${s.failures}`
  const r = s.replays
  if (!r) return summary
  return (
    summary +
    `\n  启用期间同序任务通过 ${rate(r)} · 共 ${r.tokens} Token` +
    (r.passes ? ` · 每次成功 ${Math.round(r.tokens / r.passes)} Token` : '') +
    (r.estimated ? ` · 含 ${r.estimated} 次估算` : '')
  )
}

const file = 'aicode-skills/verified-checks/SKILL.md'

function markdown(strategy: Strategy, checks: CheckResult[]) {
  const { repair } = strategy
  return [
    '---',
    'name: verified-checks',
    repair
      ? 'description: 参考项目中已复验的修复步骤定位检查失败，按授权修改并复查。'
      : 'description: 在项目改动后按已验证的顺序执行检查，报告每步结果和未验证事项。',
    '---',
    '# 验证项目改动',
    '',
    '先核对当前项目的脚本和依赖。仅在已授权且项目可信时逐项执行，遵守现有审批与隔离要求。',
    '',
    ...strategy.checks.map((name, index) => {
      const result = checks.find((r) => r.command === name)
      if (!result?.green || result.passes <= strategy.confirmations)
        throw Error('缺少近期通过记录，请先重新验证 ' + name)
      return index + 1 + '. 执行 `' + name + '`。历史任务最终通过 ' + rate(result)
    }),
    ...(repair
      ? [
          `2. 若检查失败，用 \`${repair.inspect}\` 定位原因。只有用户要求修复且有写入授权时，才考虑用 \`${repair.change}\` 修改。修改后重新执行 \`${strategy.checks[0]}\`。`,
        ]
      : []),
    '',
    '已记录的完整序列通过 ' +
      rate(strategyOutcomes(strategy)) +
      (repair
        ? '。仅统计观察到完整修复过程的任务。'
        : '。同一任务内按检查首次出现的顺序和最后一次结果计数。'),
    '这些结果仅适用于来源项目的既往任务。项目脚本、依赖或环境变化后请重新验证。',
    '如有检查失败或受权限限制，请说明原因和未验证范围。不要将未执行的检查报告为通过。',
    '',
  ].join('\n')
}

export function registerLearning(
  ctx: Context,
  ui: Pick<TerminalUI, 'select'>,
  root: string,
  signal: () => AbortSignal = () => new AbortController().signal,
) {
  return ctx.dialog.add(
    'learn',
    '[rollback | forget | export]  当前项目检查经验和验证策略',
    async (arg) => {
      const lessons = ctx.get('lessons')
      const evolution = ctx.get('evolution')
      if (!lessons || !evolution)
        return '项目学习已关闭。启动时指定 --allow、--sandbox、--verify 或 --exec，并省略 --no-learn。'
      const checks = lessons.list()
      const strategies = evolution.list()
      if (!arg) {
        const selected = preferredStrategy(ctx, ctx.get('tools')?.specs() ?? [], strategies, checks)
        return [
          '本项目检查 · 最终通过/记录数 · 最近结果',
          ...checks.map((s) => s.command + ' · ' + rate(s) + ' · ' + (s.green ? '通过' : '失败')),
          '策略 · 首次发现后，另需两次独立任务验证',
          ...strategies.map((s) => describe(s) + (selected?.item === s ? ' · 当前建议' : '')),
          '/learn rollback 回滚 · /learn forget 清空 · /learn export 导出当前策略',
        ].join('\n')
      }
      if (!['rollback', 'forget', 'export'].includes(arg))
        throw Error('用法 /learn [rollback | forget | export]')
      const stop = signal()
      const confirm = async (title: string, label: string) => {
        stop.throwIfAborted()
        const index = await ui.select(title, ['取消', label])
        stop.throwIfAborted()
        return index === 1
      }
      const unchanged = () => {
        if (
          JSON.stringify([checks, strategies]) !==
          JSON.stringify([lessons.list(), evolution.list()])
        )
          throw Error('项目经验已变化，请重新确认')
      }
      if (arg === 'forget') {
        if (!(await confirm('清空本项目全部检查与策略？', '确认清空，无法撤销'))) return '已取消'
        ctx.db.exec('BEGIN IMMEDIATE')
        try {
          unchanged()
          lessons.reset()
          evolution.reset()
          ctx.db.exec('COMMIT')
        } catch (error) {
          if (ctx.db.isTransaction) ctx.db.exec('ROLLBACK')
          throw error
        }
        return '已清空本项目检查经验和策略'
      }
      const active = strategies.find((s) => s.status === 'active')
      if (!active) throw Error('尚无已启用策略，首次发现后需两次后续验证')
      if (arg === 'rollback') {
        if (
          !(await confirm('停用当前策略并恢复可用的备用策略？', '确认回滚 · ' + workflow(active)))
        )
          return '已取消'
        evolution.rollback(strategies)
        const restored = evolution.list().find((s) => s.status === 'active')
        return '已回滚 · ' + (restored ? workflow(restored) : '暂无备用策略')
      }
      const content = markdown(active, checks)
      if (!(await confirm('导出到 ' + file + '？', '确认创建 · ' + workflow(active))))
        return '已取消'
      unchanged()
      try {
        await commit(root, file, content, stop)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST')
          throw Error('文件已存在，拒绝覆盖 ' + file, { cause: error })
        throw error
      }
      return '已导出 ' + file + ' · 可使用 --skills aicode-skills 加载'
    },
  )
}
