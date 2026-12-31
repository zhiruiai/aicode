import type { Context } from 'cordis'
import { addAbortListener } from 'node:events'
import { emitKeypressEvents, type Key } from 'node:readline'
import { mouseInput, restoreInput, type Input } from './input.ts'
import { transcript } from './transcript.ts'
import type { Plugin } from '../../core/index.ts'
import type { ModelSelection } from '../model/index.ts'
import { errorText } from '../../shared.ts'
import { redactor } from '../redaction.ts'
import { observeChecks } from '../feedback.ts'
import { commandPreview, printable } from '../terminal.ts'
import type { FileApproval } from '../workspace/index.ts'
import type { ToolApproval } from '../tools.ts'
import { fileScope, type Grants, type Scope } from '../grants.ts'
import { commands } from './commands.ts'
import { Reader } from './reader.ts'
import { composer as createComposer } from './composer.ts'
import { PromptQueue } from './queue.ts'
import { Screen, type Display, type Theme } from './screen.ts'
import { terminalUI } from './ui.ts'
import { pendingInput } from './pending.ts'
import type { TerminalResources } from './resources.ts'
import { commandKeys, settings, type Preferences } from './settings.ts'
export { preferences, type Preferences } from './settings.ts'
export type { TerminalUI, Panel } from './ui.ts'
export { Editor } from './editor.ts'

export interface TuiOptions {
  root: string
  model: string
  access: string
  persistent: boolean
  resume?: boolean
  contextTokens?: number
  theme?: Theme
  preferences?: Preferences
  resources?: TerminalResources
  models?: ModelSelection
  editExternally?: (text: string, signal: AbortSignal) => Promise<string>
  filter?: () => ReturnType<typeof redactor>
  switchModel?: (name: string) => string
}
type Ask = (title: string, body: string, signal: AbortSignal, scope?: Scope) => Promise<boolean>
const sessionTitle = (name: string) => (/^[a-f0-9-]{36}$/.test(name) ? name.slice(0, 8) : name)

/** The Cordis fiber owns event listeners. Raw mode is entered only for run(). */
export function tui(options: TuiOptions) {
  let host: Context | undefined
  let active = false
  let redraw = () => {}
  let ask: Ask | undefined
  let grants: Grants | undefined
  const lifecycle = new AbortController()
  const rawFilter = (options.filter ?? redactor)()
  const filter = {
    mask: (text: string) => rawFilter.mask(printable(text)),
    chunk: (text?: string) => rawFilter.chunk(text === undefined ? undefined : printable(text)),
  }
  const feed = transcript(filter)
  const panels = terminalUI(
    () => redraw(),
    filter.mask,
    (text) => feed.add(text),
  )
  let step = ''
  let generating = ''
  // An approval can replace a queued transcript frame before it is painted.
  // Keep the latest redacted check visible alongside the pending change.
  let lastCheck = ''
  const plugin: Plugin = {
    name: 'tui',
    inject: ['dialog', 'agent', 'sessions', 'tools'],
    apply(ctx) {
      host = ctx
      ctx.provide('ui', { ...panels.api, previewTool: feed.previewTool })
      ctx.on('agent/event', (e) => {
        if (e.type === 'step')
          step = `第 ${e.step} 步 · 上下文 ~${e.contextTokens}/${options.contextTokens ?? 32000} · 预算余 ${e.remaining}`
        feed.event(e)
        redraw()
      })
      ctx.on('agent/recover', (name, before, after) => {
        if (name === ctx.dialog.name)
          feed.add(`上下文超限，缩减后重试 · ~${before} → ${after} Token`, 'warn')
        redraw()
      })
      ctx.on('agent/repair', (_, attempt, name) => {
        if (name === ctx.dialog.name) feed.add('检查尚未通过，继续修复 · ' + attempt + '/2', 'warn')
        redraw()
      })
      ctx.on('agent/compact', (name, revision) => {
        if (ctx.dialog.name === name) feed.add('自动压缩 · 摘要至第 ' + revision + ' 轮')
        redraw()
      })
      ctx.on('tool/start', (call) => {
        feed.start(call)
        redraw()
      })
      ctx.on('tool/end', (call, r) => {
        feed.end(call, r.ok, r.content)
        redraw()
      })
      observeChecks(ctx, filter.mask, (event, tone) => {
        const icon = { success: '✓ ', warn: '△ ', error: '× ' }[tone]
        const label = event.type === 'advice' ? event.message : (event.summary ?? event.name)
        const detail = event.type === 'check' ? event.detail : undefined
        lastCheck = icon + label
        const preview = detail && tone === 'error' ? ' · ' + detail.split('\n', 1)[0] : ''
        feed.add(lastCheck + preview, tone, detail)
        redraw()
      })
      ctx.on('team/progress', (index, role, state) => {
        feed.worker(index, role, state)
        redraw()
      })
      ctx.effect(() => () => {
        lifecycle.abort()
        host = undefined
      })
    },
  }
  const approveFile: FileApproval = async (change, signal) =>
    ask?.(
      change.kind + '  ' + change.path,
      change.diff,
      signal,
      change.batch ? undefined : fileScope(change.path),
    ) ?? false
  const approveTool: ToolApproval = async (call, signal) => {
    const args: unknown = JSON.parse(call.arguments)
    const query = call.name === 'web_search' ? host?.get('exaQuery')?.(args) : undefined
    return query
      ? (ask?.('联网搜索 · 发送至 Exa', query, signal, 'search') ?? false)
      : (ask?.('插件 · ' + call.name, JSON.stringify(args, null, 2), signal) ?? false)
  }
  async function approveCommand(argv: readonly string[], signal: AbortSignal) {
    return (
      ask?.('执行命令 · ' + options.access, commandPreview(argv), signal, grants?.command(argv)) ??
      false
    )
  }
  async function run(
    parent: AbortSignal,
    input: Input = process.stdin,
    output: Display = process.stdout,
  ) {
    if (!host || active) throw Error('TUI must be mounted and idle')
    const { dialog, agent, sessions } = host
    const extensions = host.get('piExtensions')
    grants = host.get('grants')?.()
    const tasks = host.get('tasks')
    const stop = new AbortController()
    const signal = AbortSignal.any([parent, lifecycle.signal, stop.signal])
    signal.throwIfAborted()
    const screen = new Screen(output, options.theme ?? (process.env.NO_COLOR ? 'mono' : 'dark'))
    const queue = new PromptQueue()
    const pending = pendingInput(host, filter.mask)
    let runningPrompt = false
    const composer = createComposer({
      ctx: host,
      root: options.root,
      signal,
      filter,
      busy: () => runningPrompt || !!queue.count,
      run: (line) => {
        job = runBatch(line)
      },
    })
    const { picker } = composer
    const reader = new Reader(screen, picker, feed.blocks)
    let retry = ''
    const prefs = settings(screen, panels.api, options.preferences)
    let review: { title: string; body: string; resolve: (ok: boolean) => void } | undefined
    let current: AbortController | undefined
    let job: Promise<void> | undefined
    let started = 0
    let usage = '就绪'
    let nextDraft: string | undefined
    let suspended = false
    async function edit(signal: AbortSignal) {
      if (!options.editExternally) throw Error('当前宿主未配置外部编辑器')
      suspended = true
      try {
        screen.close()
        await restoreInput(input, false)
        const text = await options.editExternally!(composer.editor.text, signal)
        signal.throwIfAborted()
        if (!composer.editor.setDraft(text)) throw Error('内容过长，已保留原稿')
        return '已更新草稿 · Enter 发送'
      } finally {
        suspended = false
        if (!signal.aborted) {
          input.setRawMode(true)
          input.resume()
          screen.open()
          paint(true)
        }
      }
    }
    const actions = commands({
      grants,
      approve: (title, body, signal) => ask?.(title, body, signal) ?? Promise.resolve(false),
      ctx: host,
      screen,
      reader,
      queue,
      options,
      pending,
      mask: filter.mask,
      prefs,
      edit,
      resume: () => composer.browseSessions(),
      signal: () => (current ? AbortSignal.any([signal, current.signal]) : signal),
      output,
      clear: () => feed.reset(),
      retry: () => {
        if (!retry) return false
        if (!composer.editor.setDraft(retry))
          throw Error('合并后的任务超过输入上限，请用 Ctrl+R 分别取回原问题与纠偏')
        return true
      },
    })
    let pasted: string | undefined
    let pasteTail = false
    // Disregard action keys after a paste terminator in the same input packet.
    const newPacket = () => {
      pasteTail = false
    }
    let frame: NodeJS.Timeout | undefined
    const paint = (force = false) => {
      clearTimeout(frame)
      frame = undefined
      if (signal.aborted || suspended) return
      const status = current
        ? [`运行中 ${Math.floor((Date.now() - started) / 1000)}s`, generating, step, 'Ctrl+C 取消']
            .filter(Boolean)
            .join(' · ')
        : usage
      const overlay = panels.view(output.columns, output.rows)
      screen.draw(
        {
          editor: overlay?.editor ?? composer.editor,
          images: overlay ? undefined : pending.images,
          widgets: overlay ? undefined : panels.widgets,
          expanded: prefs.expanded || !!reader.blocks,
          reading: !!reader.blocks,
          review,
          menu:
            picker.view ??
            (!current && !reader.blocks && !overlay && prefs.profile === 'pi'
              ? composer.suggestions()
              : undefined),
          blocks: overlay
            ? overlay.lines.map((text) => ({ tone: 'text', text }))
            : (reader.blocks ?? feed.blocks),
          status:
            review && lastCheck
              ? '最近检查 · ' + lastCheck + ' · ' + status
              : overlay
                ? overlay.title
                : reader.blocks
                  ? '查看记录'
                  : [pending.status, queue.status(dialog.name), panels.status, status]
                      .filter(Boolean)
                      .join(' · '),
          hint: overlay
            ? 'Enter 确认 · Esc 取消'
            : reader.blocks
              ? reader.hint
              : composer.footer(runningPrompt, prefs.hints),
          title: filter.mask(
            `${actions.model}  ·  ${options.access}  ·  ${options.persistent ? '保存' : '临时'} ${sessionTitle(dialog.name)}  ·  ${options.root}`,
          ),
        },
        force,
      )
    }
    redraw = () => {
      frame ??= setTimeout(paint, 24)
    }
    const canReview = () => screen.usable(true)
    const size = () => {
      if (!canReview()) review?.resolve(false)
      paint(true)
    }
    const done = Promise.withResolvers<void>()
    const quit = () => stop.abort()
    const fail = (err: unknown) => {
      done.reject(err)
      quit()
    }
    function welcome() {
      feed.reset()
      if (options.resources?.initial.warning) feed.add(options.resources.initial.warning, 'warn')
      feed.add('在当前工作区开始编程', 'accent')
      feed.add(prefs.hints)
      feed.add('输入任务，或用 /help 查看命令。Ctrl+C 取消当前任务，Ctrl+D 退出。')
      if (!options.persistent)
        feed.add('当前会话仅保存在内存。启动时传入 --session 名称 可持久保存。')
      for (const turn of sessions.history(dialog.name)) {
        feed.add('› ' + turn.prompt, 'accent')
        feed.add(turn.answer, 'text')
      }
      if (tasks?.draft(dialog.name))
        feed.add('上次任务未完成 · /resume-task 恢复到输入框，检查后发送', 'warn')
    }
    function finishCommand() {
      if (nextDraft !== undefined) {
        if (!composer.editor.setDraft(nextDraft)) feed.add('输入过长，未替换草稿', 'error')
        nextDraft = undefined
      }
      current = undefined
    }
    async function submit(line: string) {
      const task = new AbortController()
      let turn: AbortSignal | undefined
      const applied = [line]
      current = task
      runningPrompt = !/^[!/]/.test(line)
      step = ''
      lastCheck = ''
      started = Date.now()
      screen.scroll = 0
      composer.hint = ''
      try {
        if (line.startsWith('!')) {
          feed.add(await pending.command(line, AbortSignal.any([signal, task.signal])))
          return
        }
        if (line.startsWith('/')) {
          if (queue.count && /^\/(?:new|fork|switch|tree|clone|name|import)(?:\s|$)/.test(line))
            throw Error('队列尚有任务，请先 /continue 或 /drop all')
          const before = dialog.name
          const oldModel = actions.model
          const previous = extensions?.selection && options.models?.snapshot()
          const info = await dialog.command(line)
          if (previous && options.models)
            await extensions?.selection?.(
              previous,
              options.models.snapshot(),
              /^\/model\s+(next|previous)$/.test(line),
            )
          if (
            pending.status &&
            (oldModel !== actions.model || /^\/(?:login|logout)\b/.test(line))
          ) {
            pending.clear()
            feed.add('模型设置已变化，待发送内容已移除')
          }
          if (before !== dialog.name || /^\/(?:new|import)\b/.test(line)) grants?.clear()
          if (before !== dialog.name) {
            pending.clear()
            composer.switchDraft(before)
            usage = '就绪'
            retry = ''
            welcome()
          }
          if (info && (before === dialog.name || !line.startsWith('/switch '))) {
            if (/^\/(?:help|keys|hotkeys)$/.test(line))
              reader.show({ tone: 'muted', text: filter.mask(info) })
            else feed.add(info)
          }
          return
        }
        const cancel = AbortSignal.any([signal, task.signal])
        const transformed =
          extensions?.input && (await extensions.input(line, pending.images, cancel))
        if (extensions?.input && !transformed) {
          pending.clear()
          return
        }
        line = transformed?.text ?? line
        feed.add('› ' + line, 'accent')
        const packet = await pending.take(line, cancel)
        const images = transformed?.images ?? packet.images
        const modelName = options.models?.snapshot().current ?? actions.model
        turn = cancel
        const stream = extensions?.stream?.(modelName, line, images, turn)
        let result
        try {
          result = await agent.run(packet.prompt, {
            observeRequest(worker) {
              const observer = stream?.observeRequest?.(worker)
              return {
                ...observer,
                onToolStart(call) {
                  observer?.onToolStart?.(call)
                  if (worker || call.index || !/^[\w.-]{1,128}$/.test(call.name)) return
                  generating = '正在生成工具调用 · ' + filter.mask(call.name)
                  redraw()
                },
                finish(usage, outcome) {
                  if (!worker) generating = ''
                  observer?.finish(usage, outcome)
                },
              }
            },
            images,
            references: packet.references,
            recoveryPrompt: line,
            modelName,
            session: dialog.name,
            signal: turn,
            mask: filter.mask,
            steer() {
              const text = queue.take(dialog.name, true)
              if (text) {
                applied.push(text)
                feed.finish()
                feed.add('› 纠偏 · ' + text, 'accent')
                redraw()
              }
              return text
            },
          })
        } finally {
          await stream?.done(result, turn.aborted)
        }
        retry = ''
        feed.finish(result.answer)
        usage = actions.record(result, started)
      } catch (error) {
        if (runningPrompt) {
          queue.pause()
          retry = applied.join('\n\n')
          const draft = tasks?.draft(dialog.name)
          if (draft) retry = filter.mask(draft)
          if (draft) feed.add('可用 /resume-task 恢复任务与改动记录', 'warn')
        }
        feed.finish()
        usage = task.signal.aborted ? '已取消' : '未完成'
        feed.add(task.signal.aborted ? '已停止当前任务。' : errorText(error), 'error')
      } finally {
        finishCommand()
        runningPrompt = false
        redraw()
      }
      return turn
    }
    async function runBatch(line: string) {
      let next: string | undefined = line
      let turn: AbortSignal | undefined
      while (next && !signal.aborted) {
        turn = (await submit(next)) ?? turn
        next = queue.take(dialog.name)
      }
      if (turn && extensions)
        await extensions.notify({ type: 'agent_settled', aborted: turn.aborted }, turn)
    }
    function send(follow = false) {
      const text = composer.editor.text.trim()
      if (!text) return
      if (current) {
        if (!runningPrompt) return
        if (text.startsWith('/') || text.startsWith('!')) {
          if (!/^\/(?:queue|pause|drop|plan)(?:\s|$)/.test(text)) {
            composer.hint = '命令不排队，任务结束后再执行'
            return
          }
          void dialog
            .command(composer.editor.submit())
            .then(
              (info) => feed.add(info),
              (err) => feed.add(errorText(err), 'error'),
            )
            .finally(redraw)
        } else {
          const error = queue.add(dialog.name, text, !follow)
          composer.hint = error
          if (!error) composer.editor.submit()
        }
        return
      }
      const line = composer.editor.submit()
      if (line === '/exit' || line === '/quit') quit()
      else job = runBatch(line)
    }
    const mouse = mouseInput((pointer) => {
      if (panels.overlay || suspended || pasteTail || !screen.mouse) return
      screen.point(pointer)
      redraw()
    })
    const keypress = (char: string | undefined, key: Key) => {
      if (signal.aborted) return
      const { ctrl, name, meta, shift } = key
      if (name === 'paste-start' && pasted === undefined) {
        if (!picker.view) picker.close()
        pasted = ''
        return
      }
      if (pasted !== undefined) {
        if (name !== 'paste-end') {
          if (pasted.length <= 32768) pasted += key.sequence ?? ''
          return
        }
        if (pasted.length > 32768) composer.hint = '粘贴内容过长，未插入'
        else if (!screen.usable()) composer.hint = '窗口过小，未插入'
        else if (!review && panels.overlay) panels.paste(pasted)
        else if (!review && !reader.blocks && picker.view) picker.paste(pasted)
        else if (
          !review &&
          !reader.blocks &&
          (!current || runningPrompt) &&
          !composer.editor.paste(pasted)
        )
          composer.hint = '粘贴内容过长，未插入'
        pasted = undefined
        pasteTail = true

        redraw()
        return
      }
      if (
        name === 'paste-end' ||
        (pasteTail && (name === 'return' || name === 'enter' || name === 'f8'))
      )
        return
      if (mouse(key.sequence)) return
      if (!review && panels.overlay && !(ctrl && name === 'd')) {
        if (screen.usable() || name === 'escape' || (ctrl && name === 'c')) panels.key(char, key)
        return
      }
      if (ctrl && name === 'c') {
        panels.cancel()
        if (current) {
          queue.pause()
          current.abort()
        } else quit()
        return
      }
      if (ctrl && name === 'd') {
        quit()
        return
      }
      if (!screen.usable(!!review)) return
      if (!review && (reader.key(key, output.rows) || picker.key(char, key, output.rows))) {
        redraw()
        return
      }
      if (!current && !review && prefs.profile === 'pi' && composer.suggestionKey(key)) {
        redraw()
        return
      }
      const { action, command } = prefs.lookup(key)
      if (pasteTail && (command || action)) return
      if (name === 'pageup' || name === 'pagedown') {
        const by = Math.max(1, output.rows - 8)
        screen.scroll += (name === 'pageup' ? 1 : -1) * (review ? -by : by)
      } else if (review) {
        if (
          name === 'f8' ||
          name === 'n' ||
          name === 'escape' ||
          name === 'return' ||
          name === 'enter'
        )
          review.resolve(name === 'f8' && !ctrl && !shift && !meta && canReview())
      } else if (current && name === 'escape') {
        queue.pause()
        current.abort()
      } else if (action === 'expand') prefs.expanded = !prefs.expanded
      else if (current && !runningPrompt) return
      else if (meta && (name === 'q' || name === 'up')) {
        composer.hint = queue.restore(dialog.name, composer.editor.text, (v) =>
          composer.editor.setDraft(v),
        )
      } else if (runningPrompt && ((ctrl && name === 'q') || (meta && name === 'return')))
        send(true)
      else if (action === 'tools' || action === 'search') reader.browse(action)
      else if (action === 'sessions') composer.browseSessions()
      else if (action === 'history') composer.browseHistory()
      else if (action === 'commands') composer.browseCommands()
      else if (command || action) {
        if (current) composer.hint = '请先完成运行中的任务'
        else job = runBatch(command ?? commandKeys[action!])
      } else if (name === 'tab') {
        void composer
          .complete()
          .catch((error) => {
            composer.hint = errorText(error)
          })
          .finally(redraw)
      } else if (name === 'return' && !meta && !shift) {
        send()
      } else {
        composer.hint = composer.editor.edit(char, key) ? '' : '输入超过 32768 字符，未插入'
      }
      redraw()
    }
    const raw = input.isRaw
    const paused = input.isPaused()
    const timer = setInterval(() => {
      if (current && !review) redraw()
    }, 1000)
    using _stop = addAbortListener(signal, () => {
      panels.cancel()
      review?.resolve(false)
      done.resolve()
    })
    active = true
    try {
      panels.bind({
        picker,
        available: () => !signal.aborted && !review && !reader.blocks && !current?.signal.aborted,
        editor: (create) => {
          composer.setEditor(create)
          redraw()
        },
        setDraft(text) {
          if (current && !runningPrompt) nextDraft = text
          else if (!composer.editor.setDraft(text)) throw Error('输入过长')
          redraw()
        },
        addKey: prefs.register,
      })
      actions.register()
      input.setRawMode(true)
      emitKeypressEvents(input)
      input.prependListener('data', newPacket)
      input.on('keypress', keypress).once('end', quit).once('error', fail).resume()
      output.on('resize', size).once('error', fail)
      screen.open()
      welcome()
      if (extensions) {
        current = new AbortController()
        started = Date.now()
        try {
          await extensions.start(
            () => options.models?.snapshot().current ?? options.model,
            AbortSignal.any([signal, current.signal]),
          )
        } finally {
          finishCommand()
        }
      }
      if (options.resume) composer.browseSessions()
      paint()
      ask = async (title, body, sig, scope) => {
        if (review || signal.aborted || sig.aborted || !current || !canReview()) return false
        if (filter.mask(body) !== printable(body) || filter.mask(title) !== printable(title)) {
          feed.add('审批内容包含已配置的 API 密钥，已自动拒绝', 'error')
          return false
        }
        if (scope && grants && (await grants.permits(scope))) return !sig.aborted && !signal.aborted
        if (sig.aborted || signal.aborted || review) return false
        const choice = Promise.withResolvers<boolean>()
        review = {
          title,
          body,
          resolve: choice.resolve,
        }
        panels.cancel()
        picker.close()
        reader.close()
        using _abort = addAbortListener(sig, () => choice.resolve(false))
        try {
          paint(true)
          const ok = await choice.promise
          feed.add((ok ? '已批准 · ' : '已拒绝 · ') + title, ok ? 'success' : 'warn', body)
          return ok
        } finally {
          review = undefined
          paint(true)
        }
      }
      await done.promise
    } finally {
      quit()
      ask = undefined
      grants = undefined
      panels.close()
      picker.close()
      active = false
      clearTimeout(frame)
      clearInterval(timer)
      redraw = () => {}
      actions.dispose()
      input.off('data', newPacket)
      input.off('keypress', keypress).off('end', quit).off('error', fail)
      output.off('resize', size).off('error', fail)
      await restoreInput(input, raw, paused || input === process.stdin)
      screen.close()
      await job
    }
  }
  return { plugin, run, approveFile, approveCommand, approveTool }
}
