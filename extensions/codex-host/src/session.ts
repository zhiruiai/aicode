import { randomUUID } from 'node:crypto'
import { AcpInteractions, AcpProcess, type AcpProcessOptions } from '@codexhost/adapter-acp'
import {
  HarnessOutputChannel,
  unsupportedSteer,
  type HarnessError,
  type HarnessErrorCode,
  type HostContextCompactionItem,
  type ModelSelectCommand,
  type PermissionModeSelectCommand,
  type ThinkingSelectCommand,
  type HarnessOutput,
  type HarnessResult,
  type HarnessSession,
  type HostCommand,
  type HostEvent,
  type HostTurnSnapshot,
  type HostUsage,
  type InteractionRespondAccepted,
  type InteractionRespondCommand,
  type OpenSessionInput,
  type TurnCancelAccepted,
  type TurnCancelCommand,
  type TurnOutcome,
  type TurnStartAccepted,
  type TurnStartCommand,
  type TurnSteerAccepted,
  type TurnSteerCommand,
} from '@codexhost/harness-adapter'
import {
  harnessIdSchema,
  hostInteractionIdSchema,
  hostItemIdSchema,
  type NativeSessionRef,
} from '@codexhost/shared-contracts'
import { approvalDetails, commandPreview } from './approval.js'
import { Activity } from './activity.js'
import { choose, configure, type Ready, type Settings } from './configuration.js'
import { project, replay, totals, turnRef, type Update } from './transcript.js'

export const harnessId = harnessIdSchema.parse('aicode')

function draftProgress(value: unknown) {
  if (!value || typeof value !== 'object') return ''
  const { writes, commands, done, total, uncertain, check } = value as Record<string, unknown>
  if (
    ![writes, commands, done, total, uncertain].every(
      (n) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0,
    )
  )
    return ''
  if (!writes && !commands && !total && !uncertain && !check) return ''
  const parts = [`草稿累计写入成功 ${writes} 次`]
  if (commands) parts.push(`命令成功 ${commands} 次`)
  if (total) parts.push(`计划进度 ${done}/${total}`)
  if (uncertain) parts.push(`${uncertain} 次操作待核实`)
  if (check === 'passed' || check === 'failed')
    parts.push(check === 'passed' ? '上次项目验收通过' : '上次项目验收失败')
  else if (check === 'interrupted') parts.push('项目验收需复查')
  return parts.join('，') + '。'
}

function recoveryHint(data: unknown, fallback = '') {
  if (
    !data ||
    typeof data !== 'object' ||
    !('aicode/taskDraft' in data) ||
    data['aicode/taskDraft'] !== true
  )
    return fallback
  const progress = 'aicode/taskProgress' in data && draftProgress(data['aicode/taskProgress'])
  return (progress || fallback) + ' 发送“继续”恢复草稿，或用 /resume-task 追加要求。'
}

function stopMessage(reason: string, meta?: Record<string, unknown> | null) {
  if (reason === 'max_tokens') {
    const limit = meta?.['aicode/limit']
    if (limit === 'context') return '上下文容量不足。请减少附件或缩短输入后重试。'
    if (limit === 'budget') {
      const b = meta?.['aicode/budget']
      const count =
        b &&
        typeof b === 'object' &&
        'used' in b &&
        'limit' in b &&
        Number.isSafeInteger(b.used) &&
        Number.isSafeInteger(b.limit)
          ? `（${'estimated' in b && b.estimated ? '估算' : '已用'} ${b.used} / ${b.limit}）`
          : ''
      return `本轮 Token 预算不足${count}，已保存的改动仍保留。`
    }
    if (limit === 'output') {
      const count = meta?.['aicode/outputTokens']
      const size =
        typeof count === 'number' && Number.isSafeInteger(count) && count > 0
          ? `（本次输出 ${count} Token）`
          : ''
      return `单次输出被截断${size}。该次调用未执行，之前已保存的改动仍保留。建议分文件继续。`
    }
    return '已达到模型或任务的 Token 限制。请缩小任务范围后重试。'
  }
  if (reason === 'max_turn_requests')
    return '本轮已达到请求次数上限。请核对已有改动，再继续剩余任务。'
  if (reason === 'refusal') return '模型拒绝了这次请求。请调整任务说明。'
  return '模型提前停止，任务未完成。'
}

export const capabilities = {
  configuration: {
    selectModel: true,
    selectThinkingOption: true,
    selectPermissionMode: true,
    permissionModeScope: 'live',
  },
  history: { fork: true, forkAcrossCwd: false, rollbackLastTurn: true },
} as const

function checkpointFor({ nativeTurnKey, ...session }: HostTurnSnapshot['nativeTurnRef']) {
  return { ...session, checkpointId: nativeTurnKey }
}

export function failure(code: HarnessErrorCode, message: string) {
  const error: HarnessError = {
    code,
    message,
    retryable: code === 'sessionBusy' || code === 'unavailable' || code === 'rateLimited',
  }
  return { ok: false, error } as const
}

type Active = ReturnType<typeof project> & {
  command: TurnStartCommand
  cancelling: boolean
  provisional?: HostUsage | null
  steerTarget?: string
  compact?: HostContextCompactionItem
}
type Select = ModelSelectCommand | ThinkingSelectCommand | PermissionModeSelectCommand
type Accepted =
  | TurnStartAccepted
  | TurnSteerAccepted
  | TurnCancelAccepted
  | InteractionRespondAccepted
  | { completed: true }
type Other = Exclude<
  HostCommand,
  TurnStartCommand | TurnSteerCommand | TurnCancelCommand | InteractionRespondCommand | Select
>

// ACP uses allow_always for both scopes. Only AICode's specific IDs identify the lifetime.
function effect({ kind, optionId }: { kind: string; optionId: string }) {
  if (kind === 'allow_once' && optionId === 'allow-once') return 'allowOnce'
  if (kind === 'reject_once' && optionId === 'reject-once') return 'deny'
  if (kind === 'allow_always' && optionId === 'allow-session') return 'allowForSession'
  if (kind === 'allow_always' && optionId === 'allow-workspace') return 'allowAlways'
  return
}

export class Session implements HarnessSession {
  readonly harnessId = harnessId
  get capabilities() {
    if (!this.#steer) return this.ready.capabilities
    return {
      ...this.ready.capabilities,
      confirmedSteer: 'text' as const,
      steer: !!this.#active?.steerTarget && !this.#active.cancelling,
    }
  }
  readonly #channel = new HarnessOutputChannel<HarnessOutput>()
  readonly #activity = new Activity((event) => this.#emit(event))
  readonly outputs = this.#channel.outputs
  readonly #interactions = new AcpInteractions({
    emit: (output) => this.#channel.emit(output),
    interceptPermission: ({ toolCall, options, _meta }, { turnId }) => ({
      interaction: {
        type: 'approval',
        turnId,
        interactionId: hostInteractionIdSchema.parse(randomUUID()),
        ...(typeof _meta?.['aicode/expiresAt'] === 'string' && {
          expiresAt: _meta['aicode/expiresAt'],
        }),
        ...approvalDetails(
          toolCall.title,
          toolCall.rawInput,
          options.some((o) => o.optionId === 'allow-session'),
        ),
        actions: options.map((option) => ({
          id: option.optionId,
          label: option.name,
          effect: effect(option)!,
        })),
      },
      parseResponse: (response) => ({
        outcome:
          response.type === 'approval'
            ? { outcome: 'selected', optionId: response.actionId }
            : { outcome: 'cancelled' },
      }),
    }),
  })
  #acp!: AcpProcess
  #ref: NativeSessionRef | undefined
  #cwd!: string
  #workspaceId: string | undefined
  #turns: HostTurnSnapshot[] = []
  #active: Active | undefined
  #steer = false
  #commands = false
  #closing: Promise<void> | undefined
  #initialUsage: HostUsage | null = null
  #usage: HostUsage | null = null

  #selecting = false
  constructor(
    readonly ready: Ready,
    private settings: Settings,
    readonly release: () => void,
    private readonly processes = false,
  ) {}

  get initialState() {
    return {
      ...(this.#ref && { nativeRef: this.#ref }),
      effectiveModel: this.settings.model,
      effectivePermissionModeId: this.settings.permissionModeId,
      ...(this.capabilities.configuration.selectThinkingOption && {
        effectiveThinkingOptionId: this.settings.thinkingOptionId,
      }),
    }
  }
  get selection() {
    return this.settings
  }
  get cwd() {
    return this.#cwd
  }
  // The Host passes the destination cwd only. Authorize a transfer only from
  // this live process's native identity and an already confirmed checkpoint.
  forkReference(checkpointId: string) {
    const checkpoint = this.#turns[Number(checkpointId) - 1]?.checkpoint
    if (
      this.#closing ||
      !this.#workspaceId ||
      !checkpoint ||
      checkpoint.checkpointId !== checkpointId ||
      checkpoint.nativeSessionId !== this.#ref?.nativeSessionId
    )
      return
    return [this.#workspaceId, checkpoint.nativeSessionId, checkpointId].join(':')
  }
  get initialUsage() {
    return this.#initialUsage
  }

  async open(
    options: AcpProcessOptions & { cwd: string },
    input: OpenSessionInput,
    transfer = false,
  ): Promise<HarnessResult<HarnessSession>> {
    this.#cwd = options.cwd
    const team = this.capabilities.subagents?.observe === true
    let resume = input.kind === 'resume' ? input.nativeRef.nativeSessionId : undefined
    let history: Update[] | undefined
    try {
      const acp = (this.#acp = AcpProcess.spawn({
        ...options,
        stderr: 'discard',
        onSessionUpdate: (update) => {
          if (history && update.sessionId === resume) history.push(update)
          else if (update.sessionId === this.#ref?.nativeSessionId) {
            const request = update.update._meta?.['aicode/request']
            if (update.update.sessionUpdate === 'session_info_update' && request !== undefined)
              return this.#recordRequest(request)
            if (
              (team || this.processes) &&
              this.#activity.update(update, this.#active, this.settings)
            )
              return
            this.#active?.output.update(update)
          }
        },
        transformIncoming: (message) => {
          if ('method' in message && message.method === '$/cancel_request')
            this.#interactions.cancelAll('expired')
          return message
        },
        clientHandlers: {
          requestPermission: async (request) => {
            const active = this.#active
            if (
              !active ||
              active.cancelling ||
              this.settings.permissionModeId === 'read-only' ||
              request.sessionId !== this.#ref?.nativeSessionId ||
              !request.toolCall.rawInput ||
              request.options.some((option) => !effect(option))
            )
              return { outcome: { outcome: 'cancelled' } }
            if (request.toolCall.title === 'run' || request.toolCall.title === 'manageProcess') {
              if (
                !this.processes ||
                request.options.some((option) => option.kind === 'allow_always') ||
                [...commandPreview(request.toolCall.rawInput)].length > 500
              )
                return { outcome: { outcome: 'cancelled' } }
            }
            return this.#interactions.requestPermission(request, { turnId: active.command.turnId })
          },
        },
      }))
      const { connection } = acp
      const init = await acp.bounded(
        connection.initialize({
          protocolVersion: 1,
          clientCapabilities: {
            _meta: {
              'aicode/team': team,
              'aicode/sessionProcesses': this.processes,
              'aicode/progress': true,
              'aicode/steer': true,
              'aicode/commands': true,
            },
          },
        }),
      )
      if (
        init.agentInfo?.name !== 'aicode' ||
        !init.agentCapabilities?.loadSession ||
        (team && init.agentCapabilities._meta?.['aicode/team'] !== true) ||
        (this.processes && init.agentCapabilities._meta?.['aicode/sessionProcesses'] !== true) ||
        init.protocolVersion !== 1
      ) {
        await this.close()
        return failure('protocolError', 'AICode with ACP v1 history is required')
      }
      this.#steer = init.agentCapabilities._meta?.['aicode/steer'] === true
      this.#commands = init.agentCapabilities._meta?.['aicode/commands'] === true
      const fork = init.agentCapabilities.sessionCapabilities?.fork
      const workspace = fork?._meta?.['aicode/workspaceId']
      if (typeof workspace === 'string' && /^[a-f0-9]{24}$/.test(workspace))
        this.#workspaceId = workspace
      let expected: number | undefined
      if (input.kind === 'fork' || input.kind === 'rollbackLastTurn') {
        const key = input.kind === 'fork' ? 'aicode/revision' : 'aicode/beforeLastTurn'
        if (
          fork?._meta?.[key] !== true ||
          (transfer && fork._meta['aicode/forkAcrossCwd'] !== true)
        ) {
          await this.close()
          return failure('unsupported', 'Update AICode to fork at a saved revision')
        }
        const source = input.sourceRef.nativeSessionId
        const revision = input.kind === 'fork' ? Number(input.checkpoint.checkpointId) : undefined
        const derived = await acp.bounded(
          connection.unstable_forkSession({
            sessionId: source,
            cwd: this.#cwd,
            mcpServers: [],
            _meta: { [key]: revision ?? true, ...(transfer && { 'aicode/forkAcrossCwd': true }) },
          }),
        )
        if (!derived.sessionId || derived.sessionId === source) {
          await this.close()
          return failure('protocolError', 'AICode fork did not create a distinct session')
        }
        const end = derived._meta?.['aicode/revision']
        if (typeof end !== 'number' || (revision !== undefined && end !== revision)) {
          await this.close()
          return failure('protocolError', 'AICode fork returned an invalid revision')
        }
        expected = end
        resume = derived.sessionId
      }
      if (resume) {
        history = []
        const loaded = await acp.bounded(
          connection.loadSession({ cwd: this.#cwd, mcpServers: [], sessionId: resume }),
        )
        await configure(acp, resume, loaded, this.settings)
        this.#ref = { harnessId, nativeSessionId: resume, formatVersion: 1 }
        this.#turns = replay(this.#ref, history)
        history = undefined
        if (expected !== undefined && this.#turns.length !== expected) {
          await this.close()
          return failure('protocolError', 'AICode fork history does not match the checkpoint')
        }
        for (const turn of this.#turns) turn.checkpoint = checkpointFor(turn.nativeTurnRef)
        this.#initialUsage = this.#usage = totals(loaded._meta?.['aicode/sessionUsage'])
      }
      void acp.failed.catch(() =>
        this.#fault(failure('processExited', 'AICode connection closed').error),
      )
      return { ok: true, value: this }
    } catch (cause) {
      await this.close().catch(() => undefined)
      if (cause && typeof cause === 'object' && 'code' in cause) {
        if (cause.code === -32002)
          return failure('sessionNotFound', 'AICode session not found in this workspace')
        if (cause.code === -32004)
          return failure('checkpointNotFound', 'AICode fork revision not found')
      }
      return failure(
        'unavailable',
        'Unable to open AICode. Check the installation, model and workspace.',
      )
    }
  }

  async readSnapshot() {
    if (this.#closing) return failure('invalidState', 'AICode session closed')
    if (this.#active) return failure('sessionBusy', 'AICode is running')
    return {
      ok: true,
      value: structuredClone({ turns: this.#turns, state: this.initialState }),
    } as const
  }

  hasBackgroundWork() {
    return this.#activity.busy
  }

  async stopBackgroundWork(): Promise<HarnessResult<void>> {
    if (this.#closing) return failure('invalidState', 'AICode session closed')
    if (!this.processes) return failure('unsupported', 'Session processes are disabled')
    if (this.#ref && this.#activity.busy) {
      try {
        const response = await this.#acp.bounded(
          this.#acp.connection.request('_aicode/stopBackgroundWork', {
            sessionId: this.#ref.nativeSessionId,
          }),
          10000,
          false,
        )
        if (
          !response ||
          typeof response !== 'object' ||
          !('stopped' in response) ||
          response.stopped !== true
        )
          return failure('protocolError', 'AICode could not confirm stopping background commands')
      } catch {
        return failure('unavailable', 'AICode background commands could not be stopped')
      }
    }
    return { ok: true, value: undefined }
  }

  execute(command: TurnStartCommand): Promise<HarnessResult<TurnStartAccepted>>
  execute(command: TurnSteerCommand): Promise<HarnessResult<TurnSteerAccepted>>
  execute(command: TurnCancelCommand): Promise<HarnessResult<TurnCancelAccepted>>
  execute(command: InteractionRespondCommand): Promise<HarnessResult<InteractionRespondAccepted>>
  execute(command: Select): Promise<HarnessResult<{ completed: true }>>
  execute(command: Other): Promise<HarnessResult<never>>
  async execute(command: HostCommand): Promise<HarnessResult<Accepted>> {
    if (this.#closing) return failure('invalidState', 'AICode session closed')
    if (this.#selecting) return failure('sessionBusy', 'AICode is applying settings')
    switch (command.type) {
      case 'model.select':
      case 'thinking.select':
      case 'permissionMode.select': {
        if (this.#active)
          return failure('sessionBusy', 'Wait for the current turn before switching')
        const next = choose(this.ready, command, this.settings)
        if (!next) return failure('invalidRequest', 'Unsupported AICode setting')
        if (next.permissionModeId === 'read-only' && this.#activity.busy)
          return failure('sessionBusy', 'Stop background commands before switching to read-only')
        this.#selecting = true
        try {
          if (this.#ref) await configure(this.#acp, this.#ref.nativeSessionId, this.settings, next)
          if (this.#closing) return failure('invalidState', 'AICode session closed')
          this.settings = next
          this.#emit({ type: 'session.state.changed', state: this.initialState })
          return { ok: true, value: { completed: true } }
        } catch {
          const problem = failure(
            'protocolError',
            'AICode could not confirm settings. Reopen this thread.',
          )
          this.#fault(problem.error)
          return problem
        } finally {
          this.#selecting = false
        }
      }
      case 'turn.start': {
        if (this.#active) return failure('sessionBusy', 'AICode is running')
        const text = command.input.map((part) => part.text).join('\n')
        if (!text.trim() || !text.isWellFormed())
          return failure('invalidRequest', '请输入有效的文字。')
        const local = /^\/(permissions|compact)(?:\s|$)/.exec(text.trim())?.[1]
        if (local && !this.#commands)
          return failure('unsupported', '当前版本不支持该命令，请同步升级 AICode 和桌面插件。')
        if (local === 'permissions' && !/^\/permissions(?: (session|reset))?$/.test(text.trim()))
          return failure(
            'invalidRequest',
            '请使用 /permissions、/permissions session 或 /permissions reset。',
          )
        if (local === 'compact') {
          if (!this.#turns.length) return failure('invalidState', '还没有可压缩的已完成对话。')
          if (text.trim().slice('/compact'.length).trim().length > 1000)
            return failure('invalidRequest', '请将压缩要求控制在 1000 字符以内。')
        }
        // An oversized ACP frame is rejected with id:null and cannot settle a pending request.
        // Reserve 1 KiB for the JSON-RPC envelope, session ID and revision.
        if (Buffer.byteLength(JSON.stringify(text)) > 1024 * 1024 - 1024)
          return failure(
            'invalidRequest',
            'AICode requests are limited to 1 MiB. Reference large files by path.',
          )
        const { turnId } = command
        this.#active = {
          command,
          cancelling: false,
          ...project(turnId, (event) => this.#emit(event)),
        }
        this.#emit({ type: 'turn.started', turnId })
        if (local === 'compact') {
          const item: HostContextCompactionItem = {
            type: 'contextCompaction',
            itemId: hostItemIdSchema.parse(turnId + ':compact'),
          }
          this.#active.compact = item
          this.#emit({ type: 'item.started', turnId, item })
        }
        void this.#run(local ? text.trim() : text, !!local)
        return { ok: true, value: { turnId } }
      }
      case 'turn.cancel': {
        const active = this.#active
        if (!active || active.command.turnId !== command.turnId)
          return failure('invalidState', 'Turn is not active')
        if (!this.#ref) active.cancelling = true
        else if (!active.cancelling) {
          active.cancelling = true
          try {
            await this.#acp.bounded(
              this.#acp.connection.cancel({ sessionId: this.#ref.nativeSessionId }),
              5000,
            )
          } catch {
            return failure('processExited', 'AICode cancellation failed')
          }
          if (this.#active === active) this.#interactions.cancelAll()
        }
        return { ok: true, value: { cancellationRequested: true } }
      }
      case 'interaction.respond':
        if (this.#active?.cancelling) return failure('invalidState', 'Turn is being cancelled')
        return this.#interactions.respond(command)
      case 'turn.steer': {
        if (!this.#steer || command.imagePaths?.length) return unsupportedSteer('AICode')
        const active = this.#active
        if (
          !active?.steerTarget ||
          active.cancelling ||
          active.command.turnId !== command.turnId ||
          !this.#ref
        )
          return failure('invalidState', 'AICode turn is no longer accepting input')
        const prompt = command.input.map((part) => part.text).join('\n')
        if (!prompt.trim() || !prompt.isWellFormed() || prompt.length > 32768)
          return failure('invalidRequest', 'Expected a steering message up to 32768 characters')
        // Only an explicit refusal allows Host to requeue. A lost receipt may follow delivery.
        const receipt = await this.#acp.bounded(
          this.#acp.connection.request('_aicode/steer', {
            sessionId: this.#ref.nativeSessionId,
            turnId: active.steerTarget,
            prompt,
          }),
          null,
        )
        if (
          !receipt ||
          typeof receipt !== 'object' ||
          !('accepted' in receipt) ||
          typeof receipt.accepted !== 'boolean'
        )
          throw Error('AICode could not confirm steering delivery')
        if (!receipt.accepted) return failure('invalidState', 'AICode did not consume the message')
        // Host projects accepted input live. Group it with the original prompt on snapshot reads.
        const text = active.command.input.map((part) => part.text).join('\n') + '\n\n' + prompt
        active.command = { ...active.command, input: [{ type: 'text', text }] }
        return { ok: true, value: { accepted: true } }
      }
      default:
        return failure('unsupported', 'AICode ACP configuration is fixed at startup')
    }
  }

  #emit(event: HostEvent) {
    this.#channel.emit({ kind: 'event', event })
  }

  #recordRequest(usage: unknown, ephemeral = false) {
    const active = this.#active
    if (!active || active.cancelling) return
    const point = totals(usage)
    if (point?.inputTokens !== undefined && point.outputTokens !== undefined && point.totalTokens) {
      this.#emit({
        type: 'usage.request',
        request: {
          requestId: randomUUID(),
          inputTokens: point.inputTokens,
          outputTokens: point.outputTokens,
          ...(point.cachedInputTokens && { cachedInputTokens: point.cachedInputTokens }),
        },
      })
    }
    if (ephemeral) return
    const prior =
      active.provisional === undefined && this.#turns.length ? this.#usage : active.provisional
    this.#publishUsage(active, totals(usage, prior))
  }

  #publishUsage(active: Active, usage: HostUsage | null) {
    const previous = active.provisional
    if (
      previous === usage ||
      (previous &&
        usage &&
        previous.inputTokens === usage.inputTokens &&
        previous.outputTokens === usage.outputTokens &&
        previous.cachedInputTokens === usage.cachedInputTokens)
    )
      return
    active.provisional = usage
    this.#emit({ type: 'session.usage.changed', usage, observedForTurnId: active.command.turnId })
  }

  async #run(text: string, local: boolean) {
    try {
      // Desktop prewarms drafts. Persist only once the first prompt arrives.
      if (!this.#ref) {
        const created = await this.#acp.bounded(
          this.#acp.connection.newSession({ cwd: this.#cwd, mcpServers: [] }),
        )
        const { sessionId } = created
        await configure(this.#acp, sessionId, created, this.settings)
        if (!this.#active) return
        this.#ref = { harnessId, nativeSessionId: sessionId, formatVersion: 1 }
        this.#emit({ type: 'session.state.changed', state: this.initialState })
        if (this.#active.cancelling) return this.#finish({ status: 'cancelled' })
      }
      if (!this.#active) return
      if (this.#steer && !local) this.#active.steerTarget = randomUUID()
      const { stopReason, usage, _meta } = await this.#acp.bounded(
        this.#acp.connection.prompt({
          sessionId: this.#ref.nativeSessionId,
          prompt: [{ type: 'text', text }],
          _meta: {
            'aicode/expectedRevision': this.#turns.length,
            'aicode/turnId': this.#active.steerTarget,
          },
        }),
        null,
      )
      if (!this.#active) return
      if (stopReason === 'cancelled') {
        const hint = recoveryHint(_meta)
        return this.#finish({ status: 'cancelled', ...(hint && { reason: hint.trim() }) })
      }
      if (stopReason !== 'end_turn')
        return this.#finish({
          status: 'failed',
          error: failure('nativeFailure', stopMessage(stopReason, _meta) + recoveryHint(_meta))
            .error,
        })
      if (_meta?.['aicode/ephemeral'] === true) {
        if (usage) this.#recordRequest(usage, true)
        const hint = recoveryHint(_meta)
        if (hint)
          this.#active.output.update({
            sessionId: this.#ref.nativeSessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: '\n' + hint.trim() },
            },
          })
        return this.#finish({ status: 'succeeded' }, true)
      }
      this.#usage = totals(usage, this.#turns.length ? this.#usage : undefined)
      this.#publishUsage(this.#active, this.#usage)
      this.#finish({ status: 'succeeded' })
    } catch (cause) {
      if (cause && typeof cause === 'object' && 'code' in cause && cause.code === -32003) {
        this.#fault(
          failure('invalidState', 'AICode history changed. Reopen this thread to continue.').error,
        )
        return
      }
      const code = cause instanceof Error && 'code' in cause ? cause.code : undefined
      const data = cause instanceof Error && 'data' in cause ? cause.data : undefined
      const reason = code === -32603 && cause instanceof Error ? cause.message : ''
      const http = /^Model HTTP ([45]\d{2})$/.exec(reason)?.[1]
      const denied = http === '401' || http === '403'
      let kind: HarnessErrorCode = 'nativeFailure'
      let message = '任务未完成，请检查模型连接和项目诊断。'
      let fallback = ''
      if (code === -32005) message = '当前会话没有可恢复的任务。'
      else if (code === -32006) message = '无法读取任务草稿。本次未启动任务，原草稿未被覆盖。'
      else if (code === -32800) message = '本轮请求超时。'
      else if (reason === 'Interrupted model stream')
        message = '模型连接中断，未执行不完整的工具调用。'
      else if (reason === 'Model network request failed') {
        kind = 'unavailable'
        message = '未能连接到模型服务，请检查网络、代理和模型地址。'
      } else if (reason === 'Empty model response') {
        let completed = 0
        let writes = 0
        for (const { item, outcome } of this.#active?.items ?? []) {
          if (item.type !== 'toolExecution' || outcome.status !== 'succeeded') continue
          if (item.toolName.startsWith('aicode.')) completed++
          if (['aicode.write', 'aicode.edit', 'aicode.rename'].includes(item.toolName)) writes++
        }
        message = '模型未返回最终答复。'
        if (writes) fallback = `本轮文件写入或重命名成功 ${writes} 次，请先核对改动。`
        else if (completed)
          fallback = `本轮有 ${completed} 次工具调用成功，未确认文件写入。请核对执行结果。`
      } else if (reason.startsWith('TypeScript contract changed or unavailable'))
        message = 'TypeScript 接口约定已更改或不可用，请恢复原接口。'
      else if (reason.startsWith('Project verification failed.'))
        message = '项目验证未通过，请检查验证命令和本次改动。'
      else if (reason.startsWith('TypeScript checks failed')) {
        const codes = reason.match(/\bTS\d{3,5}\b/g)?.slice(0, 3)
        message =
          'TypeScript 检查未通过' + (codes?.length ? '（' + codes.join('、') + '）' : '') + '。'
      } else if (http === '429') {
        kind = 'rateLimited'
        message = '模型服务限流（HTTP 429），请稍后再试或切换模型。'
      } else if (http) {
        if (denied) kind = 'authenticationRequired'
        else if (http.startsWith('5')) kind = 'unavailable'
        message = `模型请求失败（HTTP ${http}）。` + (denied ? '请核对密钥和模型访问权限。' : '')
      }
      this.#finish({
        status: 'failed',
        error: failure(kind, message + recoveryHint(data, fallback)).error,
      })
    }
  }

  #fault(error: HarnessError) {
    if (this.#closing) return
    this.#finish({ status: 'failed', error })
    this.#emit({ type: 'session.faulted', error })
    void this.close().catch(() => undefined)
  }

  #finish(outcome: TurnOutcome, ephemeral = false) {
    const active = this.#active
    if (!active) return
    this.#active = undefined
    this.#interactions.cancelAll()
    active.output.finish(outcome)
    this.#activity.finish(active, outcome)
    const { input, turnId } = active.command
    if (active.compact)
      this.#emit({ type: 'item.completed', turnId, snapshot: { item: active.compact, outcome } })
    // The durable total counts committed turns only. Don't add the live readings twice.
    if (outcome.status !== 'succeeded' && active.provisional !== undefined)
      this.#publishUsage(active, this.#usage)
    // AICode only commits successful turns. Failed/cancelled turns consume no revision.
    if (ephemeral || outcome.status === 'cancelled') {
      this.#emit({ type: 'turn.completed', turnId, outcome, ephemeral: true })
    } else if (outcome.status === 'succeeded' && this.#ref) {
      const nativeTurnRef = turnRef(this.#ref, this.#turns.length + 1)
      const checkpoint = checkpointFor(nativeTurnRef)
      this.#turns.push({
        nativeTurnRef,
        checkpoint,
        input,
        items: active.items,
        outcome,
        model: this.settings.model,
      })
      this.#emit({
        type: 'turn.completed',
        turnId,
        outcome: { ...outcome, checkpoint },
        nativeTurnRef,
      })
    } else {
      // Host needs a retained failure to end the pending UI turn, even without a native revision.
      this.#emit({ type: 'turn.completed', turnId, outcome })
    }
  }

  close() {
    if (!this.#closing) {
      this.#finish({ status: 'cancelled' })
      this.#activity.close()
      this.#channel.end()
      this.#closing = (this.#acp?.close(this.processes ? 5000 : 500) ?? Promise.resolve()).finally(
        this.release,
      )
    }
    return this.#closing
  }
}
