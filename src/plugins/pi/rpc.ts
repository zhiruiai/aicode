import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { addAbortListener } from 'node:events'
import type { Readable, Writable } from 'node:stream'
import type { Context } from 'cordis'
import { z } from 'zod'
import { terminalContext } from '../../shared.ts'
import { transfer } from '../sessions/transfer.ts'
import { resolve } from 'node:path'
import type { ImageAttachment, ModelRetry } from '../../contracts.ts'
import type { ModelSelection } from '../model/index.ts'
import type { ToolApproval } from '../tools.ts'
import { validateImages } from '../images.ts'
import { printable, redactor } from '../redaction.ts'
import { skillCommands, skillPrompt, skillReference } from '../extensions/skills.ts'
import { rpcImage, serveJsonRpc } from '../rpc.ts'
import { events, modelInfo } from './events.ts'
import { history, HistoryError, messageCounts } from './history.ts'
import { piUi } from './ui.ts'

const envelope = z.looseObject({ id: z.string().max(256).optional(), type: z.string().max(128) })
const name = z
  .string()
  .trim()
  .min(1)
  .max(256)
  .refine((s) => s.isWellFormed() && !s.includes('\0'))
const mode = z.enum(['one-at-a-time', 'all'])
const text = z.string().refine((s) => !!s.trim() && s.isWellFormed())
const images = z.array(rpcImage).max(3).optional()
const failure = (error: string, command = 'error', id?: string) => ({
  id,
  type: 'response',
  command,
  success: false,
  error,
})
function take(queue: string[], mode: string) {
  return queue.splice(0, mode === 'all' ? queue.length : 1).join('\n\n')
}

export function piRpc(
  contextWindow = 32000,
  workspace?: { root: string; write?: boolean; exec?: boolean },
) {
  const ui = piUi()
  const { mask } = redactor()
  const approveTool: ToolApproval = async (call, signal) =>
    !call.requiresApproval ||
    (mask(call.name) === call.name &&
      mask(call.arguments) === call.arguments &&
      ui.controls.confirm(call.name, call.arguments, { signal }))
  async function run(
    ctx: Context,
    input: Readable,
    output: Writable,
    signal: AbortSignal,
    initial: string | undefined,
    models: ModelSelection,
  ) {
    const extensions = ctx.get('piExtensions')
    const startup = models.snapshot()
    const choices = [...new Set([startup.current, ...startup.scope])].filter(
      (id) => id && mask(id) === id,
    )
    let session: string = initial ?? randomUUID()
    const steering: string[] = [],
      followUp: string[] = []
    let steeringMode = 'one-at-a-time',
      followUpMode = steeringMode
    let active: AbortController | undefined, work: Promise<void> | undefined
    let accepting = false
    let compacting = false
    let autoCompact = true
    let shellOutput = ''
    let abortRetry: (() => void) | undefined
    let bash = false
    let contextTokens: number | undefined
    return serveJsonRpc(
      input,
      output,
      signal,
      (stop, send) => {
        ui.connect(send)
        const retry: ModelRetry = {
          onStart(info, cancel) {
            abortRetry = cancel
            send({ type: 'auto_retry_start', ...info })
          },
          onEnd(info) {
            abortRetry = undefined
            send({ type: 'auto_retry_end', ...info })
          },
        }
        const update = () =>
          send({ type: 'queue_update', steering: steering.map(mask), followUp: followUp.map(mask) })
        const clear = () => {
          const removed = {
            steering: steering.splice(0).map(mask),
            followUp: followUp.splice(0).map(mask),
          }
          update()
          return removed
        }
        const change = (next: string, reason: 'new' | 'resume' | 'fork') => {
          const previousSessionFile = mask(session)
          session = next
          shellOutput = ''
          contextTokens = undefined
          clear()
          return extensions?.notify({ type: 'session_start', reason, previousSessionFile })
        }
        const release = ctx.on('agent/event', (event) => {
          if (event.type === 'step') contextTokens = event.contextTokens
        })
        const summary = (note: { text: string; revision: number }) => ({
          summary: mask(note.text),
          firstKeptEntryId: 'u' + (note.revision + 1),
          tokensBefore: contextTokens,
        })
        const offCompact = ctx.on('agent/compact', (name) => {
          if (name !== session) return
          const note = ctx.sessions.summary(name)
          if (!note) return
          send({ type: 'compaction_start', reason: 'threshold' })
          send({
            type: 'compaction_end',
            reason: 'threshold',
            result: summary(note),
            aborted: false,
            willRetry: false,
          })
        })
        stop.addEventListener(
          'abort',
          () => {
            release()
            offCompact()
          },
          { once: true },
        )
        stop.addEventListener('abort', ui.close, { once: true })
        function getEntries(since?: string) {
          return (
            history(ctx, session, models.snapshot().current, { type: 'get_entries', since }) as {
              entries: object[]
            }
          ).entries
        }
        const ready = extensions?.start({
          getSessionId: () => session,
          getEntries: () => getEntries(),
        })
        ready?.catch(() => ui.cancel())
        async function exclusive<T>(task: (signal: AbortSignal) => Promise<T>) {
          const controller = (active = new AbortController())
          const pending = Promise.resolve().then(() =>
            task(AbortSignal.any([stop, controller.signal])),
          )
          work = pending.then(
            () => {},
            () => {},
          )
          try {
            return await pending
          } finally {
            active = undefined
          }
        }
        function before(type: string, fields: object) {
          return exclusive(
            async (signal) => (await extensions!.before(type, fields, signal)) && !signal.aborted,
          )
        }
        async function drive(
          prompt: string,
          controller: AbortController,
          attachments?: ImageAttachment[],
          references?: string[],
        ) {
          const cancel = AbortSignal.any([stop, controller.signal])
          using _listener = addAbortListener(cancel, ui.cancel)
          accepting = true
          try {
            while (prompt && !cancel.aborted) {
              const route = models.snapshot().current
              const { done, observeRequest } =
                extensions?.stream?.(route, prompt, attachments, cancel, send) ??
                events(ctx, send, route, prompt, attachments)
              try {
                const context = shellOutput
                shellOutput = ''
                const result = await ctx.agent.run(terminalContext(context, prompt), {
                  retry,
                  observeRequest,
                  autoCompact,
                  recoveryPrompt: context ? prompt : undefined,
                  session,
                  signal: cancel,
                  modelName: route,
                  images: attachments,
                  references,
                  mask,
                  steer() {
                    if (!steering.length || cancel.aborted) return
                    const entry = take(steering, steeringMode)
                    update()
                    return entry
                  },
                })
                await done(result)
              } catch {
                await done(undefined, cancel.aborted)
                break
              }
              // A committed exchange is the first point at which both stable IDs exist.
              try {
                const n = ctx.sessions.revision(session)
                for (const entry of getEntries(n > 1 ? 'a' + (n - 1) : undefined))
                  send({ type: 'entry_appended', entry })
              } catch {
                ui.controls.notify('Turn saved. Could not publish the history update.', 'warning')
              }
              attachments = undefined
              references = undefined
              if (cancel.aborted || !(steering.length || followUp.length)) break
              prompt = steering.length ? take(steering, steeringMode) : take(followUp, followUpMode)
              update()
            }
          } finally {
            accepting = false
            const event = { type: 'agent_settled', aborted: cancel.aborted }
            if (extensions) await extensions.notify(event, cancel)
            active = undefined
            send(event)
          }
        }
        return async (packet) => {
          const parsed = envelope.safeParse(packet)
          if (!parsed.success) return failure('Invalid request')
          const cmd = parsed.data
          const { type: command, id } = cmd
          if (command === 'extension_ui_response') {
            ui.respond(cmd)
            return
          }
          const reply = (data?: unknown) => ({ type: 'response', command, id, success: true, data })
          const fail = (message: string) => failure(message, command, id)
          try {
            if (command === 'abort_bash' && !bash) return reply()
            if (command === 'abort' || command === 'abort_bash') {
              active?.abort()
              ui.cancel()
              await work
              return reply()
            }
            await ready
            const { current, thinking, levels } = models.snapshot()
            const model = modelInfo(current)
            const identity = {
              sessionId: mask(session),
              sessionName: mask(session),
              sessionFile: ctx.sessions.persistent ? mask(session) : undefined,
            }
            switch (command) {
              case 'abort_retry':
                abortRetry?.()
                return reply()
              case 'set_auto_retry':
                retry.enabled = z.boolean().parse(cmd.enabled)
                if (!retry.enabled) abortRetry?.()
                return reply()
              case 'set_auto_compaction':
                autoCompact = z.boolean().parse(cmd.enabled)
                return reply()
              case 'get_state':
                return reply({
                  ...identity,
                  model,
                  thinkingLevel: thinking,
                  isStreaming: !!active && !compacting,
                  isCompacting: compacting,
                  steeringMode,
                  followUpMode,
                  autoCompactionEnabled: autoCompact,
                  messageCount: messageCounts(ctx, session).totalMessages,
                  pendingMessageCount: steering.length + followUp.length,
                })
              case 'get_context_usage':
                return reply({
                  tokens: contextTokens ?? null,
                  contextWindow,
                  percent:
                    contextTokens === undefined ? null : (contextTokens / contextWindow) * 100,
                })
              case 'get_available_models':
                return reply({ models: choices.map(modelInfo) })
              case 'get_available_thinking_levels':
                return reply({ levels })
              case 'get_commands':
                return reply({
                  commands: [
                    ...(extensions?.commands() ?? []),
                    ...skillCommands(ctx).map(({ name, description }) => ({
                      name: 'skill:' + name,
                      description: mask(description),
                      source: 'skill',
                      sourceInfo: { source: 'local', scope: 'temporary', origin: 'top-level' },
                    })),
                  ],
                })
              case 'get_session_stats':
              case 'get_messages':
              case 'get_tree':
              case 'get_entries':
              case 'get_last_assistant_text':
              case 'get_fork_messages':
                return reply(history(ctx, session, current, cmd))
              case 'set_steering_mode':
                steeringMode = mode.parse(cmd.mode)
                return reply()
              case 'set_follow_up_mode':
                followUpMode = mode.parse(cmd.mode)
                return reply()
              case 'clear_queue':
                return reply(clear())
              case 'steer':
              case 'follow_up':
              case 'prompt': {
                if (compacting) return fail('Compaction in progress')
                if (active && !accepting) return fail('Not accepting queued input')
                let prompt = text.parse(cmd.message)
                let references: string[] | undefined
                let files: ImageAttachment[] | undefined = images.parse(cmd.images)
                if (files) validateImages(files)
                const extension = extensions?.command(prompt)
                if (extension && command === 'prompt' && !active) {
                  await exclusive(extension)
                  return reply({ disposition: 'handled' })
                }
                let behavior: 'steer' | 'followUp' | undefined
                if (command !== 'prompt' || active) {
                  const mode =
                    command === 'prompt'
                      ? cmd.streamingBehavior
                      : command === 'steer'
                        ? 'steer'
                        : 'followUp'
                  if (mode !== 'steer' && mode !== 'followUp')
                    return fail('Busy: choose steer or followUp')
                  behavior = mode
                }
                const intercept = extensions?.input
                if (intercept) {
                  const running = active
                  const packet = running
                    ? await intercept(prompt, files, running.signal, behavior)
                    : await exclusive((signal) => intercept(prompt, files, signal))
                  if (!packet) return reply({ disposition: 'handled' })
                  if (active !== running || (running && !accepting))
                    return fail('Run changed during input processing')
                  prompt = packet.text
                  files = packet.images
                }
                const skill = /^\/skill:([\w-]+)(?:\s+([\s\S]*))?$/.exec(prompt)
                if (skill) {
                  const entry = skillCommands(ctx).find((item) => item.name === skill[1])
                  if (!entry || active || command !== 'prompt')
                    return fail('Skill unavailable or busy')
                  prompt = await exclusive(async (signal) => {
                    const text = await skillPrompt(entry, skill[2] ?? '', signal, printable)
                    if (!entry.manual) references = await skillReference(ctx, entry.name, signal)
                    return text
                  })
                }
                if (behavior) {
                  if (
                    files?.length ||
                    prompt.length > 32768 ||
                    steering.length + followUp.length >= 16
                  )
                    return fail('Queue accepts up to 16 text inputs of 32768 characters')
                  const queue = behavior === 'steer' ? steering : followUp
                  queue.push(prompt)
                  update()
                  return reply({ disposition: 'queued' })
                }
                const controller = (active = new AbortController())
                send(reply({ disposition: 'started' }))
                work = drive(prompt, controller, files, references)
                await work
                return
              }
            }
            if (active) return fail('Run in progress')
            switch (command) {
              case 'set_model':
              case 'cycle_model': {
                if (command === 'cycle_model' && choices.length < 2) return reply(null)
                const next =
                  command === 'set_model'
                    ? name.parse(cmd.provider) + '/' + name.parse(cmd.modelId)
                    : choices[(choices.indexOf(current) + 1) % choices.length]!
                if (!choices.includes(next)) return fail('Model outside startup scope')
                models.select(next === startup.current ? '' : next)
                const value = modelInfo(next)
                const state = models.snapshot()
                const level = state.thinking
                if (level !== thinking) send({ type: 'thinking_level_changed', level })
                await extensions?.selection?.(
                  { current, thinking },
                  state,
                  command === 'cycle_model',
                )
                return reply(
                  command === 'set_model'
                    ? value
                    : { model: value, thinkingLevel: level, isScoped: !!startup.scope.length },
                )
              }
              case 'cycle_thinking_level':
              case 'set_thinking_level': {
                if (command === 'cycle_thinking_level' && levels.length < 2) return reply(null)
                const level =
                  command === 'set_thinking_level'
                    ? z.enum(levels).parse(cmd.level)
                    : levels[(levels.indexOf(thinking) + 1) % levels.length]!
                models.think(level)
                if (level !== thinking) send({ type: 'thinking_level_changed', level })
                await extensions?.selection?.(
                  { current, thinking },
                  { current, thinking: level },
                  false,
                )
                return reply(command === 'set_thinking_level' ? undefined : { level })
              }
              case 'export_html': {
                if (!workspace?.write || !ctx.tools.has('write'))
                  return fail('Export requires write access')
                const file = z
                  .string()
                  .regex(/\.html$/)
                  .parse(cmd.outputPath ?? randomUUID() + '.html')
                const path = await exclusive((signal) =>
                  transfer(workspace.root, mask, signal).save(
                    file,
                    ctx.sessions.export(session, 1024 * 1024),
                  ),
                )
                return reply({ path: resolve(workspace.root, path) })
              }
              case 'bash': {
                if (!workspace?.exec || !ctx.tools.has('run'))
                  return fail('Bash requires --exec and run')
                const line = text.parse(cmd.command)
                const exclude = z.boolean().optional().parse(cmd.excludeFromContext)
                // Windows often resolves bash to the WSL launcher even with no Linux install.
                const gitBash = resolve(
                  process.env.ProgramFiles ?? 'C:\\Program Files',
                  'Git/bin/bash.exe',
                )
                const program =
                  process.platform === 'win32' && existsSync(gitBash) ? gitBash : 'bash'
                const call = {
                  id: randomUUID(),
                  name: 'run',
                  arguments: JSON.stringify({ program, args: ['-c', line] }),
                }
                bash = true
                try {
                  const result = await exclusive(async (signal) => {
                    try {
                      return (await ctx.tools.batch([call], signal))[0]
                    } catch (error) {
                      if (!signal.aborted) throw error
                      return undefined
                    }
                  })
                  if (!result) return reply({ output: '', cancelled: true, truncated: false })
                  const match = /^(?:Error: )?exit (\d+)(?:\n|$)/.exec(result.content)
                  if (!match) return fail('Bash failed or was denied')
                  const output = mask(result.content.slice(match[0].length))
                  if (!exclude) shellOutput = (shellOutput + '\n' + output).slice(-8192)
                  return reply({
                    output,
                    exitCode: Number(match[1]),
                    cancelled: false,
                    truncated: output.includes('[…truncated…]'),
                  })
                } finally {
                  bash = false
                }
              }
              case 'compact': {
                const instructions = z.string().max(1000).optional().parse(cmd.customInstructions)
                compacting = true
                send({ type: 'compaction_start', reason: 'manual' })
                let result
                let aborted = false
                try {
                  result = await exclusive(async (signal) => {
                    try {
                      return summary(
                        await ctx.agent.compact(session, { instructions, mask, signal }),
                      )
                    } finally {
                      aborted = signal.aborted
                    }
                  })
                  return reply(result)
                } finally {
                  compacting = false
                  send({
                    type: 'compaction_end',
                    reason: 'manual',
                    result,
                    aborted,
                    willRetry: false,
                    errorMessage: result || aborted ? undefined : 'Compaction failed',
                  })
                }
              }
              case 'new_session':
                if (cmd.parentSession !== undefined)
                  return fail('Use clone or fork for a related session')
                if (extensions && !(await before('session_before_switch', { reason: 'new' })))
                  return reply({ cancelled: true })
                await change(randomUUID(), 'new')
                return reply({ cancelled: false })
              case 'switch_session': {
                const next = name.parse(cmd.sessionPath)
                if (!ctx.sessions.has(next)) return fail('Unknown workspace session')
                if (
                  extensions &&
                  !(await before('session_before_switch', {
                    reason: 'resume',
                    sessionFile: next,
                    targetSessionFile: next,
                  }))
                )
                  return reply({ cancelled: true })
                await change(next, 'resume')
                return reply({ cancelled: false })
              }
              case 'set_session_name': {
                const next = name.parse(cmd.name)
                if (next === session) return reply()
                if (ctx.sessions.has(next)) return fail('Name already in use')
                if (ctx.sessions.has(session)) ctx.sessions.rename(session, next)
                session = next
                const event = { type: 'session_info_changed', name: mask(next) }
                send(event)
                await extensions?.notify(event)
                return reply()
              }
              case 'clone':
              case 'fork': {
                const next = randomUUID()
                const revision =
                  command === 'fork'
                    ? Number(
                        z
                          .string()
                          .regex(/^u[1-9]\d*$/)
                          .parse(cmd.entryId)
                          .slice(1),
                      )
                    : undefined
                const draft = revision
                  ? ctx.sessions.range(session, revision - 1, 1)[0]?.prompt
                  : undefined
                const last = ctx.sessions.revision(session)
                if (!revision && !last) return fail('Cannot clone an empty session')
                const entryId = revision ? cmd.entryId : 'a' + last
                if (
                  extensions &&
                  !(await before('session_before_fork', {
                    entryId,
                    position: revision ? 'before' : 'at',
                  }))
                )
                  return reply({ cancelled: true, text: '' })
                ctx.sessions.fork(session, next, revision, revision ? 'before' : 'clone')
                await change(next, 'fork')
                return reply({ cancelled: false, text: draft && mask(draft) })
              }
              default:
                return fail('Unsupported command')
            }
          } catch (error) {
            if (error instanceof HistoryError) return fail(error.message)
            return fail(error instanceof z.ZodError ? 'Invalid arguments' : 'Operation failed')
          }
        }
      },
      { drainOnEof: true, invalid: failure, eof: ui.close },
    ).finally(ui.close)
  }
  return { ui, run, approveTool }
}
