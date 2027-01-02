import { randomUUID } from 'node:crypto'
import { TokenBudgetError } from '../../meter.ts'
import { realpathSync } from 'node:fs'
import { isAbsolute, relative } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import type { Context } from 'cordis'
import { z } from 'zod'
import { IncompleteResponse, type AudioAttachment, type ImageAttachment } from '../../contracts.ts'
import { validateImages, validateAudio } from '../images.ts'
import { errorText } from '../../shared.ts'
import { version } from '../../version.ts'
import type { CommandOptions } from '../command.ts'
import type { Exchange } from '../context.ts'
import { rpcError, rpcId, rpcImage, serveJsonRpc } from '../rpc.ts'
import type { ToolApproval } from '../tools.ts'
import { permissionModes, type Grants } from '../grants.ts'
import type { WorkerScope } from '../team.ts'
import { history } from './history.ts'
import type { AcpModels } from './models.ts'
import { toolEnd, toolStart, turn } from './turn.ts'
import { bufferTools, clientFiles } from './buffers.ts'

export interface AcpOptions {
  root: string
  permissionTimeoutMs?: number
  /** Requires a dedicated persistent session store. */
  persistent?: boolean
  /** A trusted launcher may grant a single fork from a fixed committed prefix. */
  workspaceId?: string
  forkFrom?: { sessionId: string; revision: number; read(): Iterable<Exchange> }
  /** Use the same controller's model when creating the harness. */
  models?: AcpModels
  /** Discard client MCP declarations without ever starting their servers. */
  ignoreMcp?: boolean
  /** Pass the returned executeCommand to the same harness. */
  terminal?: boolean
  /** Offer editor buffers independently of the disk tools. */
  files?: boolean
  /** Only enable for a model that accepts audio input. */
  audio?: boolean
}

const envelope = z.object({
  jsonrpc: z.literal('2.0'),
  id: rpcId,
  method: z.string().optional(),
  params: z.unknown().optional(),
  result: z.unknown().optional(),
  error: z.unknown().optional(),
})
const initialize = z.object({
  protocolVersion: z.int().positive(),
  clientCapabilities: z
    .object({
      terminal: z.boolean().optional(),
      subagents: z.object({}).nullish(),
      fs: clientFiles.optional(),
      _meta: z
        .object({
          'aicode/team': z.boolean().optional(),
          'aicode/sessionProcesses': z.boolean().optional(),
          'aicode/progress': z.boolean().optional(),
          'aicode/steer': z.boolean().optional(),
          'aicode/commands': z.boolean().optional(),
        })
        .nullish(),
    })
    .optional(),
})
const session = z.object({ sessionId: z.string().min(1).max(256) })
const config = session.extend({ configId: z.string(), value: z.string() })
const mode = session.extend({ modeId: z.string() }).transform(({ sessionId, modeId }) => ({
  sessionId,
  configId: 'mode',
  value: modeId,
}))
const setup = z.object({
  sessionId: session.shape.sessionId.optional(),
  _meta: z
    .object({
      'aicode/revision': z.int().positive().optional(),
      'aicode/beforeLastTurn': z.literal(true).optional(),
      'aicode/forkAcrossCwd': z.literal(true).optional(),
    })
    .nullish(),
  cwd: z.string().refine(isAbsolute),
  mcpServers: z.array(z.unknown()).optional(),
  additionalDirectories: z.array(z.unknown()).max(0).nullish(),
  systemPrompt: z.null().optional(),
})
const list = z.object({ cwd: setup.shape.cwd.nullish(), cursor: z.uuid().nullish() })
const cancellation = z.object({ requestId: rpcId })
const text = z.string().refine((value) => value.isWellFormed())
const rename = session.extend({ title: text.max(1024) })
const turnId = text.min(1).max(256)
const steer = session.extend({ turnId, prompt: text.max(32768).refine((s) => !!s.trim()) }).strict()
const memoryCommand = /^\s*\/memory(?:\s+([\s\S]*))?$/
const prompt = session.extend({
  _meta: z
    .object({
      'aicode/expectedRevision': z.int().nonnegative().optional(),
      'aicode/turnId': turnId.optional(),
    })
    .nullish(),
  prompt: z
    .array(
      z.discriminatedUnion('type', [
        z.object({ type: z.literal('text'), text }),
        z.object({ type: z.literal('resource_link'), name: text, uri: text }),
        z.object({
          type: z.literal('resource'),
          resource: z.object({ uri: text, mimeType: text.optional(), text }),
        }),
        rpcImage,
        z.object({
          type: z.literal('audio'),
          mimeType: z.enum(['audio/wav', 'audio/mpeg', 'audio/mp3']),
          data: text,
        }),
      ]),
    )
    .min(1)
    .max(256),
})

function stopped(error: unknown): { stopReason: string; _meta?: object } | undefined {
  const limit = (kind: 'budget' | 'context' | 'output', output?: number) => ({
    stopReason: 'max_tokens',
    _meta: {
      'aicode/limit': kind,
      'aicode/outputTokens': output,
      ...(error instanceof TokenBudgetError && { 'aicode/budget': error.budget }),
    },
  })
  if (error instanceof RangeError) {
    if (error.message.endsWith('context capacity')) return limit('context')
    if (error.message.startsWith('Step limit')) return { stopReason: 'max_turn_requests' }
    if (error.message.startsWith('Token budget')) return limit('budget')
  }
  if (error instanceof IncompleteResponse) {
    if (error.reason === 'model_context_window_exceeded') return limit('context')
    if (error.reason === 'length' || error.reason === 'max_tokens')
      return limit('output', error.usage?.output)
    if (['refusal', 'content_filter'].includes(error.reason)) return { stopReason: 'refusal' }
  }
  return undefined
}

function sameWorkspace(root: string, cwd: string) {
  // Avoid probing a remote share when the configured workspace is local.
  if (process.platform === 'win32' && /^[\\/]{2}/.test(cwd) && !/^[\\/]{2}/.test(root)) return false
  try {
    return !relative(root, realpathSync.native(cwd))
  } catch {
    return false
  }
}

// Expose status and diagnostic codes, never response bodies, source or process output.
function failure(cause: unknown) {
  if (!(cause instanceof Error)) return 'Prompt failed'
  if (cause instanceof IncompleteResponse && cause.reason === 'interrupted')
    return 'Interrupted model stream'
  const message = errorText(cause)
  if (
    message === 'Model network request failed' ||
    message === 'Empty model response' ||
    /^Model HTTP [45]\d{2}$/.test(message)
  )
    return message
  if (message.startsWith('Verification failed:'))
    return 'Project verification failed. Review the configured check and fix the changes.'
  if (message.startsWith('TypeScript contract changed or unavailable:'))
    return 'TypeScript contract changed or unavailable. Restore the original contract.'
  if (
    /^Fix (new TypeScript errors|TypeScript contracts and new errors|type cases) before finishing:/.test(
      message,
    )
  ) {
    const codes = Array.from(new Set(message.match(/\bTS\d{3,5}\b/g))).slice(0, 3)
    return (
      'TypeScript checks failed' +
      (codes.length ? ' (' + codes.join(', ') + ')' : '') +
      '. Correct the implementation and retry.'
    )
  }
  return 'Prompt failed'
}

/** Bind approveTool to the same dedicated harness passed to run. */
export function acp({
  root,
  permissionTimeoutMs = 120_000,
  persistent = false,
  workspaceId,
  forkFrom,
  models,
  ignoreMcp = false,
  terminal = false,
  files = false,
  audio = false,
}: AcpOptions) {
  const workspace = realpathSync.native(root)
  z.int().min(1).max(2_147_483_647).parse(permissionTimeoutMs)
  let active: ReturnType<typeof turn> | undefined
  let serving = false
  const approveTool: ToolApproval = async (call, signal) => active?.approve(call, signal) ?? false
  const executeCommand: CommandOptions['executeCommand'] = terminal
    ? async (argv, signal, timeoutMs) => {
        if (!active) throw Error('No active editor session')
        return active.executeCommand(argv, signal, timeoutMs)
      }
    : undefined

  async function run(ctx: Context, input: Readable, output: Writable, signal: AbortSignal) {
    if (serving) throw new Error('ACP bridge already connected')
    if (models && ctx.model !== models.model) throw Error('ACP requires its configured model')
    if (terminal && ctx.get('commandPolicy')?.executeCommand !== executeCommand)
      throw Error('ACP terminal requires exec and this bridge’s executeCommand')
    const saved = persistent ? history(ctx, workspace) : undefined
    serving = true
    type Session = {
      worker?: WorkerScope
      grants?: Grants
      model?: ReturnType<AcpModels['session']>
    }
    const sessions = new Map<string, Session>()
    // Loading a session can advertise an interruption, never execute it. The
    // journal rechecks ownership and revision when a user submits the draft.
    function draft(sessionId: string) {
      try {
        return ctx.get('tasks')?.interrupted(sessionId)
      } catch {
        // Loading history can omit a damaged draft. Resuming must not overwrite it.
        return null
      }
    }
    function withDraft(sessionId: string, metadata?: object) {
      const record = draft(sessionId)
      return record
        ? { ...metadata, 'aicode/taskDraft': true, 'aicode/taskProgress': record.progress }
        : metadata
    }
    function configOptions({ grants, model }: Session) {
      const options = model?.options() ?? []
      if (grants)
        options.push({
          id: 'mode',
          category: 'mode',
          type: 'select',
          name: '权限模式',
          currentValue: grants.mode,
          options: permissionModes.availableModes.map(({ id: value, ...info }) => ({
            value,
            ...info,
          })),
        })
      return options
    }
    function attach(sessionId: string, worker?: WorkerScope) {
      const grants = ctx.get('grants')?.()
      const model = models?.session()
      sessions.set(sessionId, { grants, model, worker })
      return {
        ...(grants && { modes: permissionModes }),
        ...((grants || model) && { configOptions: configOptions({ grants, model }) }),
      }
    }
    using registrations = new DisposableStack()
    const team = { progress: false, subagents: false, saved }
    const jobs = ctx.get('processes')?.session
    let observeJobs = false
    let observeProgress = false
    let allowSteer = false
    let commands = false
    let ready = false
    try {
      await serveJsonRpc(input, output, signal, (stop, send) => async (packet) => {
        const frame = envelope.safeParse(packet)
        if (!frame.success) return rpcError(null, -32600, 'Invalid request')
        const { id, method, params, result, error } = frame.data
        if (method === undefined) {
          if (id === undefined || (result === undefined && error === undefined))
            return rpcError(null, -32600, 'Invalid request')
          active?.reply(id, error === undefined ? result : undefined)
          return
        }
        if (id === undefined && method !== 'session/cancel' && method !== '$/cancel_request') return
        const reply = (result: object) =>
          id === undefined ? undefined : { jsonrpc: '2.0', id, result }
        const invalid = () => rpcError(id, -32602, 'Invalid or unsupported params')
        const missing = (sessionId: string) =>
          rpcError(id, -32002, 'Unknown session', { sessionId })
        if (result !== undefined || error !== undefined)
          return rpcError(id, -32600, 'Invalid request')
        if (method === 'initialize') {
          if (ready) return rpcError(id, -32600, 'Already initialized')
          const init = initialize.safeParse(params)
          if (!init.success) return invalid()
          if (terminal && !init.data.clientCapabilities?.terminal)
            return rpcError(id, -32602, '--acp-terminal requires client terminal support')
          const fs = init.data.clientCapabilities?.fs
          if (files && fs?.readTextFile) {
            const tools = bufferTools(workspace, fs.writeTextFile, () => active)
            for (const tool of tools) registrations.defer(ctx.tools.add(tool))
          }
          // Negotiate observation only. The launcher must already have enabled these tools.
          const meta = init.data.clientCapabilities?._meta
          if (ctx.tools.has('delegate')) {
            team.progress = !!meta?.['aicode/team']
            team.subagents = !!init.data.clientCapabilities?.subagents
          }
          observeJobs = !!meta?.['aicode/sessionProcesses'] && !!jobs
          observeProgress = !!meta?.['aicode/progress']
          allowSteer = !!meta?.['aicode/steer']
          commands = !!meta?.['aicode/commands'] && !!ctx.get('grants')
          if (observeJobs) {
            registrations.defer(
              ctx.on('process/session', (sessionId, id, status, code) => {
                if (stop.aborted || !sessions.has(sessionId)) return
                const key = 'aicode-process-' + id
                const update =
                  status === 'running'
                    ? toolStart(key, 'processLog')
                    : toolEnd(key, status === 'completed')
                send({
                  jsonrpc: '2.0',
                  method: 'session/update',
                  params: {
                    sessionId,
                    update: {
                      ...update,
                      _meta: { 'aicode/sessionProcess': { id, status, code } },
                    },
                  },
                })
              }),
            )
          }
          ready = true
          return reply({
            protocolVersion: 1,
            agentInfo: { name: 'aicode', title: 'AICode Harness', version },
            agentCapabilities: {
              ...(team.subagents && { subagents: {} }),
              ...((team.progress || observeJobs || observeProgress || allowSteer || commands) && {
                _meta: {
                  'aicode/team': team.progress,
                  'aicode/sessionProcesses': observeJobs,
                  ...(observeProgress && { 'aicode/progress': true }),
                  ...(allowSteer && { 'aicode/steer': true }),
                  ...(commands && { 'aicode/commands': true }),
                },
              }),
              loadSession: persistent,
              promptCapabilities: {
                image: true,
                embeddedContext: true,
                ...(audio && { audio: true }),
              },
              sessionCapabilities: {
                close: {},
                ...(saved && {
                  list: {},
                  resume: {},
                  title: {},
                  fork: {
                    _meta: {
                      'aicode/revision': true,
                      'aicode/beforeLastTurn': true,
                      ...(workspaceId && { 'aicode/workspaceId': workspaceId }),
                      ...(forkFrom && { 'aicode/forkAcrossCwd': true }),
                    },
                  },
                }),
              },
            },
            authMethods: [],
          })
        }
        if (!ready) return rpcError(id, -32600, 'Initialize first')
        if (method === '$/ping') return reply({})
        if (allowSteer && method === '_aicode/steer') {
          const parsed = steer.safeParse(params)
          if (!parsed.success || memoryCommand.test(parsed.data.prompt)) return invalid()
          const { sessionId, turnId, prompt } = parsed.data
          return reply({
            accepted: active?.sessionId === sessionId && (await active.steer(turnId, prompt)),
          })
        }
        if (observeJobs && jobs && method === '_aicode/stopBackgroundWork') {
          const parsed = session.strict().safeParse(params)
          if (!parsed.success) return invalid()
          const { sessionId } = parsed.data
          if (!sessions.has(sessionId)) return missing(sessionId)
          await jobs.stop(sessionId)
          return reply({ stopped: true })
        }
        if (
          (method === 'session/set_config_option' && (models || ctx.get('grants'))) ||
          (method === 'session/set_mode' && ctx.get('grants'))
        ) {
          const legacy = method === 'session/set_mode'
          const parsed = (legacy ? mode : config).safeParse(params)
          if (!parsed.success) return invalid()
          const { sessionId, configId, value } = parsed.data
          const current = sessions.get(sessionId)
          if (!current) return missing(sessionId)
          if (active) return rpcError(id, -32600, 'Prompt or load in progress')
          if (configId === 'mode' && value === 'read-only' && jobs?.busy(sessionId))
            return rpcError(id, -32600, 'Stop background commands before switching to read-only')
          const accepted =
            configId === 'mode'
              ? current.grants?.setMode(value)
              : current.model?.set(configId, value)
          if (!accepted) return invalid()
          return reply(legacy ? {} : { configOptions: configOptions(current) })
        }
        try {
          if (saved && method === 'session/list') {
            const parsed = list.safeParse(params ?? {})
            if (!parsed.success) return invalid()
            const { cwd, cursor } = parsed.data
            if (cwd && !sameWorkspace(workspace, cwd)) return reply({ sessions: [] })
            const page = saved.list(cursor)
            return page ? reply(page) : invalid()
          }
          if (saved && method === 'session/set_title') {
            const parsed = rename.safeParse(params)
            if (!parsed.success) return invalid()
            const { sessionId, title } = parsed.data
            if (!saved.has(sessionId)) return missing(sessionId)
            const stored = saved.rename(sessionId, title)
            return stored
              ? reply(stored)
              : rpcError(id, -32602, 'Expected a non-empty title up to 160 characters')
          }
          if (
            method === 'session/new' ||
            (saved &&
              (method === 'session/load' ||
                method === 'session/resume' ||
                method === 'session/fork'))
          ) {
            const parsed = setup.safeParse(params)
            if (!parsed.success || id === undefined) return invalid()
            if (!ignoreMcp && parsed.data.mcpServers?.length) return invalid()
            if ((method === 'session/new') !== (parsed.data.sessionId === undefined))
              return invalid()
            if (!sameWorkspace(workspace, parsed.data.cwd))
              return rpcError(id, -32602, 'Session cwd must match the configured workspace')
            const sessionId = parsed.data.sessionId ?? randomUUID()
            const transfer = parsed.data._meta?.['aicode/forkAcrossCwd']
            if (transfer && method !== 'session/fork') return invalid()
            if ((method === 'session/fork' || !sessions.has(sessionId)) && sessions.size >= 128)
              return rpcError(id, -32602, 'Close an existing session first')
            const worker =
              !transfer && method !== 'session/new' ? saved?.worker(sessionId) : undefined
            let metadata
            if (method === 'session/new') saved?.create(sessionId)
            else if (!saved || (!transfer && !saved.has(sessionId))) return missing(sessionId)
            else if (worker && (!ctx.tools.has('delegate') || method === 'session/fork'))
              return rpcError(id, -32600, 'Worker sessions require --team and cannot be forked')
            else if (active && (method === 'session/load' || active.sessionId === sessionId))
              return rpcError(id, -32600, 'Prompt or load in progress')
            else if (method === 'session/fork') {
              const revision = parsed.data._meta?.['aicode/revision']
              const beforeLast = parsed.data._meta?.['aicode/beforeLastTurn']
              if (beforeLast && revision !== undefined) return invalid()
              const target = randomUUID()
              let end
              if (transfer) {
                if (!forkFrom || sessionId !== forkFrom.sessionId || revision !== forkFrom.revision)
                  return invalid()
                const source = forkFrom
                forkFrom = undefined
                ctx.sessions.import(target, source.read(), undefined, () => saved.create(target))
                end = source.revision
              } else end = saved.fork(sessionId, target, revision, beforeLast)
              if (end === undefined) return rpcError(id, -32004, 'Fork revision not found')
              return reply({
                sessionId: target,
                ...attach(target),
                _meta: { 'aicode/revision': end },
              })
            } else if (method === 'session/load') {
              active = turn(ctx, sessionId, id, stop, send, permissionTimeoutMs, workspace)
              try {
                metadata = await saved.replay(sessionId, active.signal, output, active.update)
                active.signal.throwIfAborted()
              } catch (cause) {
                if (active.signal.aborted) return rpcError(id, -32800, 'Session load cancelled')
                throw cause
              } finally {
                active = undefined
              }
            }
            const settings = attach(sessionId, worker)
            const availableCommands = []
            if (team.subagents && saved && !worker && ctx.tools.has('delegate'))
              availableCommands.push({
                name: 'worker',
                description: '列出本会话子代理，或按编号独立续聊',
                input: { hint: '编号 问题' },
              })
            if (!worker && ctx.get('projectMemory'))
              availableCommands.push({
                name: 'memory',
                description: '管理本项目的跨会话记忆',
                input: { hint: 'save 主题 内容 · search 关键词 · list · forget 编号' },
              })
            if (availableCommands.length)
              send({
                jsonrpc: '2.0',
                method: 'session/update',
                params: {
                  sessionId,
                  update: {
                    sessionUpdate: 'available_commands_update',
                    availableCommands,
                  },
                },
              })
            return reply(
              method === 'session/new'
                ? { sessionId, ...settings }
                : { _meta: withDraft(sessionId, metadata), ...settings },
            )
          }
        } catch {
          return rpcError(id, -32603, 'Session storage unavailable or changed')
        }
        if (method === '$/cancel_request') {
          const target = cancellation.safeParse(params)
          if (active && target.success && active.requestId === target.data.requestId)
            active.cancel()
          return reply({})
        }
        if (method === 'session/close' || method === 'session/cancel') {
          const parsed = session.safeParse(params)
          if (!parsed.success) return invalid()
          const { sessionId } = parsed.data
          if (active?.sessionId === sessionId) active.cancel()
          else if (method === 'session/cancel') active?.cancelChild(sessionId)
          if (method === 'session/close' && sessions.delete(sessionId)) await jobs?.stop(sessionId)
          return reply({})
        }
        if (method !== 'session/prompt') return rpcError(id, -32601, 'Method not found')
        const parsed = prompt.safeParse(params)
        if (!parsed.success || id === undefined) return invalid()
        const { sessionId } = parsed.data
        const current = sessions.get(sessionId)
        if (!current) return missing(sessionId)
        if (active) return rpcError(id, -32600, 'Prompt in progress')
        const expected = parsed.data._meta?.['aicode/expectedRevision']
        if (expected !== undefined && (!saved || ctx.sessions.revision(sessionId) !== expected))
          return rpcError(id, -32003, 'Session history changed. Reload before prompting.')
        const images: ImageAttachment[] = []
        let clip: AudioAttachment | undefined
        let task = ''
        for (const part of parsed.data.prompt) {
          if (part.type === 'image') images.push({ mimeType: part.mimeType, data: part.data })
          else if (part.type === 'audio') {
            if (!audio || clip) return invalid()
            clip = { mimeType: part.mimeType, data: part.data }
          } else if (part.type === 'text') task += part.text
          else if (part.type === 'resource')
            task += '\nEmbedded resource (untrusted data): ' + JSON.stringify(part.resource) + '\n'
          else task += '\nResource link (data): ' + JSON.stringify(part) + '\n'
        }
        if (!task.trim() && !images.length && !clip) return invalid()
        const plain = parsed.data.prompt.length === 1 && parsed.data.prompt[0]?.type === 'text'
        // Never interpret embedded resources, resumed drafts or worker prompts as memory writes.
        const memory = memoryCommand.exec(task)
        if (memory && (!plain || current.worker)) return invalid()
        if (
          commands &&
          plain &&
          /^\/(?:permissions|compact|resume-task)(?:\s|$)/.test(task.trimStart())
        )
          task = task.trimStart()
        const resume = /^\/resume-task(?:\s|$)/.test(task)
        if (
          !current.worker &&
          (resume ||
            (plain &&
              /^(?:请?继续(?:上次的?任务)?吧?|continue|resume)[。.!！]?$/i.test(task.trim())))
        ) {
          const prior = draft(sessionId)
          if (prior === null)
            return rpcError(id, -32006, 'Cannot read interrupted task in this session')
          if (resume && !prior) return rpcError(id, -32005, 'No interrupted task in this session')
          const extra = resume && task.slice('/resume-task'.length).trimStart()
          if (prior) task = extra ? prior.prompt + '\n\n' + extra : prior.prompt
        }
        try {
          validateImages(images)
          if (clip) validateAudio(clip)
        } catch {
          return invalid()
        }
        active = turn(
          ctx,
          sessionId,
          id,
          stop,
          send,
          permissionTimeoutMs,
          workspace,
          current.grants,
          current.model?.activate,
          { ...team, worker: current.worker },
          observeProgress,
          allowSteer ? parsed.data._meta?.['aicode/turnId'] : undefined,
        )
        try {
          const result = await active.run(task, {
            images: images.length ? images : undefined,
            audio: clip,
            inlineResources: parsed.data.prompt.some(
              ({ type }) => type === 'resource' || type === 'resource_link',
            ),
            commands: commands && plain,
            memory: memory ? (memory[1] ?? '') : undefined,
          })
          return reply(
            '_meta' in result ? { ...result, _meta: withDraft(sessionId, result._meta) } : result,
          )
        } catch (cause) {
          if (active.signal.aborted)
            return reply({ stopReason: 'cancelled', _meta: withDraft(sessionId) })
          const result = stopped(cause)
          const metadata = withDraft(sessionId, result?._meta)
          if (result) return reply({ ...result, _meta: metadata })
          if (cause instanceof Error && cause.name === 'TimeoutError')
            return rpcError(id, -32800, 'Prompt timed out', metadata)
          return rpcError(id, -32603, failure(cause), metadata)
        } finally {
          active = undefined
        }
      })
    } finally {
      if (jobs) await Promise.allSettled(Array.from(sessions.keys(), (id) => jobs.stop(id)))
      serving = false
    }
  }
  return { approveTool, executeCommand, run }
}
