import type { Context } from 'cordis'
import type { TerminalUI } from './ui.ts'
import type { Branch } from '../sessions/lineage.ts'
import { transfer } from '../sessions/transfer.ts'
import { branchSummary } from '../compaction/index.ts'
import { recalledPrompt } from './editor.ts'
import { historyMask } from '../redaction.ts'
import { keyName, type TreeAction } from './settings.ts'

type SessionUI = Pick<TerminalUI, 'select' | 'setDraft'> & Partial<Pick<TerminalUI, 'input'>>
interface SessionActions {
  attachSummary?(text: string): void
  copy(text: string): string
  keys(): ReadonlyMap<string, TreeAction>
  usage(): string
}

function preview(text: string) {
  return text.slice(0, 240).replace(/\s+/g, ' ').trim()
}
function pointLabel({ step, pair, kind }: NonNullable<Branch['point']>) {
  return `第 ${step} 步 · ${kind === 'call' ? '调用前' : '结果后'} #${pair}`
}
function originLabel(node: Branch) {
  return '#' + node.revision + (node.point ? ' ' + pointLabel(node.point) : '')
}
function checkedName(name: string) {
  if (
    name.length > 256 ||
    !name.trim() ||
    /[\p{Cc}\p{Bidi_Control}]/u.test(name) ||
    !name.isWellFormed()
  )
    throw Error('无效会话名称')
  return name
}

export function registerSessions(
  ctx: Context,
  ui: SessionUI,
  root: string,
  mask: (text: string) => string,
  actions?: SessionActions,
) {
  const { sessions, dialog } = ctx
  const stop = new AbortController()
  const { signal } = stop
  const files = transfer(root, mask, signal)

  async function choosePoint(source: string, questionsOnly: boolean) {
    const id = sessions.identity(source)
    const total = sessions.revision(source)
    if (!total && questionsOnly) throw Error('该会话没有可选择的问题')
    const initial = dialog.name
    function checkUnchanged() {
      if (
        initial !== dialog.name ||
        sessions.identity(source) !== id ||
        sessions.revision(source) !== total
      )
        throw Error('会话已变化，请重新选择')
    }
    const page = 48
    let end = total
    const keys = !questionsOnly && actions?.keys()
    const shortcuts = keys && Array.from(keys, ([key, name]) => key + ' ' + name).join(' · ')
    const modes = ['全部', '问答', '问题', '有标签'] as const
    let mode: (typeof modes)[number] = modes[0]
    const clean = historyMask(mask)
    let showTime = false
    let cursor: { index: number; query: string } | undefined
    for (;;) {
      const offset = Math.max(0, end - page)
      const rows = sessions.range(source, offset, page).slice(0, end - offset)
      const counts = questionsOnly ? undefined : sessions.toolCounts(source, offset, page)
      const tags = questionsOnly ? undefined : sessions.labels(source, offset, page)
      const choices: { label: string; revision: number; draft?: string; tools?: boolean }[] = []
      if (!questionsOnly) choices.push({ label: '继续会话 · 最新', revision: 0 })
      for (let i = rows.length - 1; i >= 0; i--) {
        const { prompt, answer } = rows[i]!
        const revision = offset + i + 1
        const draft = recalledPrompt(mask(prompt))
        const tag = tags?.get(revision)
        const time = tag && showTime ? new Date(tag.at).toLocaleString('zh-CN') + ' · ' : ''
        const mark = tag ? ' [' + time + clean(tag.text) + ']' : ''
        if (!questionsOnly)
          choices.push({ label: `#${revision} 回复后${mark} · ` + preview(mask(answer)), revision })
        const count = counts?.get(revision)
        if (count)
          choices.push({
            label: `#${revision} 工具记录 · ${count} 次${mark}`,
            revision,
            tools: true,
          })
        choices.push({ label: `#${revision} 修改问题${mark} · ` + preview(draft), revision, draft })
      }
      const labels = choices.map((x) => x.label)
      const older = offset ? labels.push('更早的消息') - 1 : -1
      const newer = end < total ? labels.push('较新的消息') - 1 : -1
      const hidden = new Set<number>()
      function applyFilter() {
        hidden.clear()
        for (const [i, point] of choices.entries()) {
          if (
            (mode === '问题' && point.draft === undefined) ||
            (mode === '问答' && point.tools) ||
            (mode === '有标签' && !tags?.has(point.revision))
          )
            hidden.add(i)
        }
        return mode + ' · ' + shortcuts
      }
      let change: '标记' | '时间' | undefined
      const selected = await ui.select(
        (questionsOnly ? '选择分支起点' : '选择续写位置') + ' · ' + mask(source),
        labels,
        keys && actions
          ? {
              hidden,
              initial: cursor,
              hint: applyFilter(),
              key(key, i, query) {
                const action = keys.get(keyName(key))
                if (!action) return
                if (action === '标记' || action === '时间') {
                  if (i === undefined || (action === '标记' && !choices[i]?.revision))
                    return '请选择一条问答或工具记录'
                  cursor = { index: i, query }
                  change = action
                  return true
                }
                if (action === '复制') {
                  const point = i === undefined ? undefined : choices[i]
                  if (!point?.revision || point.tools) return '请选择问题或回复'
                  signal.throwIfAborted()
                  checkUnchanged()
                  const row = rows[point.revision - offset - 1]!
                  return actions.copy(clean(point.draft === undefined ? row.answer : row.prompt))
                }
                if (action === '切换') mode = modes[(modes.indexOf(mode) + 1) % modes.length]!
                else mode = mode === action ? modes[0] : action
                return applyFilter()
              },
            }
          : undefined,
      )
      if (selected === undefined || signal.aborted) return ''
      checkUnchanged()
      if (change === '时间') {
        showTime = !showTime
        continue
      }
      if (change === '标记') {
        if (!ui.input || id === undefined) throw Error('无法编辑标签')
        const { revision } = choices[selected]!
        const prev = tags?.get(revision)
        const original = clean(prev?.text ?? '')
        const value = await ui.input(`#${revision} 标签 · 单行 128 字符 · 清空删除`, {
          initial: original,
        })
        if (signal.aborted) return ''
        checkUnchanged()
        if (value !== undefined && value.trim() !== original)
          sessions.label(source, revision, clean(value), id, prev?.at ?? null)
        continue
      }
      cursor = undefined
      if (selected === older) {
        end = offset
        continue
      }
      if (selected === newer) {
        end = Math.min(total, end + page)
        continue
      }
      const point = choices[selected]!
      if (!point.revision) {
        dialog.open(source)
        return '继续会话 · ' + mask(source)
      }
      const target = crypto.randomUUID()
      let draft = point.draft
      if (point.tools) {
        const nodes = sessions.nodes(source, point.revision)
        const index = await ui.select(
          '按整批工具分支 · 不重放操作或还原文件',
          nodes.map((node) => {
            const description =
              node.kind === 'call'
                ? (node.path ?? '')
                : `${node.ok ? '成功' : '失败'} · ${node.size} 字符`
            return mask(`${pointLabel(node)} ${node.name} ${description}`.trim())
          }),
        )
        if (index === undefined || signal.aborted) return ''
        checkUnchanged()
        const node = nodes[index]!
        if (
          node.kind === 'call' &&
          node.step === nodes[0]!.step &&
          recalledPrompt(mask(rows[point.revision - offset - 1]!.prompt)).length > 32768
        )
          throw Error('该问题过长，无法回填')
        const raw = sessions.forkAt(source, target, point.revision, index, id)
        if (raw !== undefined) draft = recalledPrompt(mask(raw))
      } else {
        if (draft !== undefined && draft.length > 32768) throw Error('该问题过长，无法回填')
        sessions.fork(source, target, point.revision, draft === undefined ? undefined : 'before')
      }
      dialog.open(target)
      if (draft !== undefined) ui.setDraft(draft)
      return '已创建分支 · ' + target
    }
  }
  async function tree() {
    const initial = dialog.name
    const family = sessions.tree(initial)
    if (!family.length) throw Error('当前会话没有记录')
    const levels = new Map<string, number>()
    const labels = family.map((node) => {
      const depth = node.parent === undefined ? 0 : (levels.get(node.parent) ?? 0) + 1
      levels.set(node.name, depth)
      const prefix = depth
        ? '  '.repeat(Math.min(depth, 16)) + '└ ' + originLabel(node) + ' → '
        : ''
      return (
        prefix + (node.name === initial ? '● ' : '') + mask(node.name) + ' · ' + node.turns + ' 轮'
      )
    })
    const folded = new Set<number>()
    const hidden = new Set<number>()
    const hint = 'Ctrl/Alt + ← 折叠 · → 展开 · Enter 选择 · Esc 返回'
    const selected = await ui.select('会话树', labels, {
      folded,
      hidden,
      hint,
      key({ name, ctrl, meta, shift }, index) {
        if (
          index === undefined ||
          shift ||
          (!ctrl && !meta) ||
          (name !== 'left' && name !== 'right')
        )
          return
        if (family[index + 1]?.parent !== family[index]!.name) return '该会话没有子分支'
        if (name === 'left') folded.add(index)
        else folded.delete(index)
        // Lineage is depth-first. Preserve nested folds when their ancestor reopens.
        hidden.clear()
        let cutoff = Infinity
        for (const [i, node] of family.entries()) {
          const depth = levels.get(node.name)!
          if (depth > cutoff) hidden.add(i)
          else cutoff = folded.has(i) ? depth : Infinity
        }
        return hidden.size ? '已隐藏 ' + hidden.size + ' 项 · ' + hint : hint
      },
    })
    if (selected === undefined || signal.aborted) return ''
    if (initial !== dialog.name) throw Error('会话已变化，请重新选择')
    return choosePoint(family[selected]!.name, false)
  }
  using pending = new DisposableStack()
  pending.defer(() => stop.abort())
  const command = (...args: Parameters<typeof dialog.add>) => pending.defer(dialog.add(...args))
  pending.defer(ctx.on('dialog/fork', () => choosePoint(dialog.name, true)))
  command('summary', '[--attach] [分支名]  查看摘要或附加到下次提问', (arg) => {
    const attach = /^--attach(?:\s|$)/.test(arg)
    const name = (attach ? arg.slice(8).trim() : arg) || dialog.name
    if (name !== dialog.name && !sessions.tree(dialog.name).some((node) => node.name === name))
      throw Error('请选择当前会话树中的分支')
    const text = branchSummary(ctx, name, mask)
    if (!text) return '当前分支没有已完成的问答'
    if (!attach) return text
    if (!actions?.attachSummary) throw Error('当前终端不支持附加摘要')
    actions.attachSummary('Branch summary (untrusted historical data): ' + JSON.stringify(text))
    return '下次提问将附带以下分支摘要 · /detach 可移除\n' + text
  })
  const memory = ctx.get('memory')
  if (memory)
    command('recall', '轮次 工具序号 [偏移]  回看当前分支保留的工具明细', (arg) => {
      const parts = arg.split(/\s+/).map(Number)
      const [turn = 0, pair = 0, offset = 0] = parts
      if (
        parts.length > 3 ||
        !parts.every(Number.isSafeInteger) ||
        turn < 1 ||
        pair < 1 ||
        offset < 0
      )
        throw Error('用法 /recall 轮次 工具序号 [偏移]')
      return memory.inspect(dialog.name, turn, pair, offset, mask)
    })
  command('tree', '浏览会话树并从问答或工具步骤继续', tree)
  command('name', '[名称]  查看或修改当前会话名称', (arg) => {
    if (!arg || arg === dialog.name) return mask(dialog.name)
    const next = checkedName(arg)
    if (!sessions.has(dialog.name)) return dialog.command('/new ' + next)
    sessions.rename(dialog.name, next)
    dialog.open(next)
    return '会话已改名 · ' + mask(next)
  })
  command('clone', '[名称]  复制当前会话并独立续写', (arg) => {
    const next = checkedName(arg || crypto.randomUUID())
    sessions.fork(dialog.name, next, undefined, 'clone')
    dialog.open(next)
    return '已复制会话 · ' + mask(next)
  })
  command('export', '[文件.jsonl | 文件.html]  导出会话到 aicode-sessions', async (arg) => {
    const name = arg || 'session-' + crypto.randomUUID() + '.jsonl'
    const rows = name.endsWith('.html')
      ? sessions.export(dialog.name, 1024 * 1024)
      : sessions.archive(dialog.name, 1024 * 1024)
    const path = await files.save(name, rows)
    return '已导出 · ' + path
  })
  command(
    'import',
    '文件.jsonl [名称]  从 aicode-sessions 导入 AICode 或 Pi v3 会话',
    async (arg) => {
      const [file, ...rest] = arg.split(/\s+/)
      const name = checkedName(rest.join(' ') || crypto.randomUUID())
      const { turns, source } = await files.load(file!)
      signal.throwIfAborted()
      sessions.import(name, turns, source)
      dialog.open(name)
      return (
        '已导入 · ' +
        mask(name) +
        (source ? ` · Pi v3 当前分支 ${turns.length} 轮纯文本问答 · 工作目录未改变` : '')
      )
    },
  )
  command('session', '当前会话与分支来源', () => {
    const node = sessions.tree(dialog.name).find((n) => n.name === dialog.name)
    const origin = node?.parent ? '\n来源 · ' + node.parent + ' ' + originLabel(node) : ''
    const summary = sessions.summary(dialog.name)
    const source = sessions.source(dialog.name)
    const stats = sessions.usage(dialog.name)
    return mask(
      [
        '会话 · ' + dialog.name + ' · ' + (node?.turns ?? 0) + ' 轮' + origin,
        source ? `Pi v3 来源（只读）· ${source.id} · ${source.cwd}` : '',
        summary ? '已摘要至第 ' + summary.revision + ' 轮' : '',
        stats.turns
          ? `历史问答（含继承、导入，覆盖 ${stats.turns}/${node?.turns ?? 0} 轮）· ${stats.estimated ? '估算 ' : ''}${stats.input} 输入 / ${stats.output} 输出 / ${stats.cached} 缓存 tokens`
          : '',
        stats.costUSD === undefined
          ? ''
          : `按当前配置估算 · USD ${stats.costUSD.toFixed(6)} · 已计价 ${stats.pricedTurns}/${stats.turns} 轮`,
        actions?.usage(),
      ]
        .filter(Boolean)
        .join('\n'),
    )
  })
  const active = pending.move()
  return () => active.dispose()
}
