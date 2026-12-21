import { randomUUID } from 'node:crypto'
import { AcpInteractions, AcpProcess, type AcpProcessOptions } from '@codexhost/adapter-acp'
import {
  HarnessOutputChannel,
  unsupportedSteer,
  type HarnessError,
  type HarnessErrorCode,
  type HarnessModelRef,
  type HarnessOutput,
  type HarnessResult,
  type HarnessSession,
  type HostCommand,
  type HostEvent,
  type HostTurnSnapshot,
  type HostUsage,
  type InteractionRespondAccepted,
  type InteractionRespondCommand,
  type TurnCancelAccepted,
  type TurnCancelCommand,
  type TurnOutcome,
  type TurnStartAccepted,
  type TurnStartCommand,
} from '@codexhost/harness-adapter'
import {
  harnessIdSchema,
  hostInteractionIdSchema,
  type NativeSessionRef,
} from '@codexhost/shared-contracts'
import { project, replay, totals, turnRef, type Update } from './transcript.js'

export const harnessId = harnessIdSchema.parse('aicode')
export const capabilities = {
  configuration: {
    selectModel: false,
    selectThinkingOption: false,
    selectPermissionMode: false,
    permissionModeScope: 'live',
  },
  history: { fork: false, forkAcrossCwd: false, rollbackLastTurn: false },
} as const

export function failure(code: HarnessErrorCode, message: string) {
  const error: HarnessError = {
    code,
    message,
    retryable: code === 'sessionBusy' || code === 'unavailable',
  }
  return { ok: false, error } as const
}

type Active = ReturnType<typeof project> & { command: TurnStartCommand; cancelling: boolean }
type Accepted = TurnStartAccepted | TurnCancelAccepted | InteractionRespondAccepted
type Other = Exclude<HostCommand, TurnStartCommand | TurnCancelCommand | InteractionRespondCommand>

function approvalDetails(input: unknown) {
  const json = JSON.stringify(input)
  // The Host truncates the approval reason at 500 characters.
  if (json.length <= 500) return json
  const path =
    input && typeof input === 'object' && 'path' in input && typeof input.path === 'string'
      ? JSON.stringify(input.path) + ' '
      : ''
  return path + '(preview, ' + json.length + ' characters) ' + json
}

export class Session implements HarnessSession {
  readonly harnessId = harnessId
  readonly capabilities = capabilities
  readonly #channel = new HarnessOutputChannel<HarnessOutput>()
  readonly outputs = this.#channel.outputs
  readonly #interactions = new AcpInteractions({
    emit: (output) => this.#channel.emit(output),
    interceptPermission: ({ toolCall, options }, { turnId }) => ({
      interaction: {
        type: 'approval',
        turnId,
        interactionId: hostInteractionIdSchema.parse(randomUUID()),
        title: toolCall.title ?? 'AICode',
        description: approvalDetails(toolCall.rawInput),
        subject: { type: 'nativeAction' },
        actions: options.map(({ optionId, name, kind }) => ({
          id: optionId,
          label: name,
          effect: kind === 'allow_once' ? 'allowOnce' : 'deny',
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
  #turns: HostTurnSnapshot[] = []
  #active: Active | undefined
  #closing: Promise<void> | undefined
  #initialUsage: HostUsage | null = null
  #usage: HostUsage | null = null

  constructor(
    readonly model: HarnessModelRef,
    readonly release: () => void,
  ) {}

  get initialState() {
    return { ...(this.#ref && { nativeRef: this.#ref }), effectiveModel: this.model }
  }
  get initialUsage() {
    return this.#initialUsage
  }

  async open(
    options: AcpProcessOptions & { cwd: string },
    resume?: string,
  ): Promise<HarnessResult<HarnessSession>> {
    this.#cwd = options.cwd
    let history: Update[] | undefined = resume ? [] : undefined
    try {
      const acp = (this.#acp = AcpProcess.spawn({
        ...options,
        stderr: 'discard',
        onSessionUpdate: (update) => {
          if (history && update.sessionId === resume) history.push(update)
          else if (update.sessionId === this.#ref?.nativeSessionId)
            this.#active?.output.update(update)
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
              request.sessionId !== this.#ref?.nativeSessionId ||
              !request.toolCall.rawInput ||
              request.options.some((o) => o.kind !== 'allow_once' && o.kind !== 'reject_once')
            )
              return { outcome: { outcome: 'cancelled' } }
            return this.#interactions.requestPermission(request, { turnId: active.command.turnId })
          },
        },
      }))
      const { connection } = acp
      const init = await acp.bounded(
        connection.initialize({ protocolVersion: 1, clientCapabilities: {} }),
      )
      if (
        init.agentInfo?.name !== 'aicode' ||
        !init.agentCapabilities?.loadSession ||
        init.protocolVersion !== 1
      ) {
        await this.close()
        return failure('protocolError', 'AICode with ACP v1 history is required')
      }
      if (resume && history) {
        const loaded = await acp.bounded(
          connection.loadSession({ cwd: this.#cwd, mcpServers: [], sessionId: resume }),
        )
        this.#ref = { harnessId, nativeSessionId: resume, formatVersion: 1 }
        this.#turns = replay(this.#ref, history)
        history = undefined
        this.#initialUsage = this.#usage = totals(loaded._meta?.['aicode/sessionUsage'])
      }
      void acp.failed.catch(() =>
        this.#fault(failure('processExited', 'AICode connection closed').error),
      )
      return { ok: true, value: this }
    } catch (cause) {
      await this.close().catch(() => undefined)
      if (resume && cause && typeof cause === 'object' && 'code' in cause && cause.code === -32002)
        return failure('sessionNotFound', 'AICode session not found in this workspace')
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

  execute(command: TurnStartCommand): Promise<HarnessResult<TurnStartAccepted>>
  execute(command: TurnCancelCommand): Promise<HarnessResult<TurnCancelAccepted>>
  execute(command: InteractionRespondCommand): Promise<HarnessResult<InteractionRespondAccepted>>
  execute(command: Other): Promise<HarnessResult<never>>
  async execute(command: HostCommand): Promise<HarnessResult<Accepted>> {
    if (this.#closing) return failure('invalidState', 'AICode session closed')
    switch (command.type) {
      case 'turn.start': {
        if (this.#active) return failure('sessionBusy', 'AICode is running')
        const text = command.input.map((part) => part.text).join('\n')
        if (!text.trim()) return failure('invalidRequest', 'Expected a prompt')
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
        void this.#run(text)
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
      case 'turn.steer':
        return unsupportedSteer('AICode')
      default:
        return failure('unsupported', 'AICode ACP configuration is fixed at startup')
    }
  }

  #emit(event: HostEvent) {
    this.#channel.emit({ kind: 'event', event })
  }

  async #run(text: string) {
    try {
      // Desktop prewarms drafts. Persist only once the first prompt arrives.
      if (!this.#ref) {
        const { sessionId } = await this.#acp.bounded(
          this.#acp.connection.newSession({ cwd: this.#cwd, mcpServers: [] }),
        )
        if (!this.#active) return
        this.#ref = { harnessId, nativeSessionId: sessionId, formatVersion: 1 }
        this.#emit({ type: 'session.state.changed', state: this.initialState })
        if (this.#active.cancelling) return this.#finish({ status: 'cancelled' })
      }
      const { stopReason, usage } = await this.#acp.bounded(
        this.#acp.connection.prompt({
          sessionId: this.#ref.nativeSessionId,
          prompt: [{ type: 'text', text }],
          _meta: { 'aicode/expectedRevision': this.#turns.length },
        }),
        null,
      )
      if (!this.#active) return
      if (stopReason === 'cancelled') return this.#finish({ status: 'cancelled' })
      if (stopReason !== 'end_turn')
        return this.#finish({
          status: 'failed',
          error: failure('nativeFailure', 'AICode stopped: ' + stopReason).error,
        })
      this.#usage = totals(usage, this.#turns.length ? this.#usage : undefined)
      this.#emit({
        type: 'session.usage.changed',
        usage: this.#usage,
        observedForTurnId: this.#active.command.turnId,
      })
      this.#finish({ status: 'succeeded' })
    } catch (cause) {
      if (cause && typeof cause === 'object' && 'code' in cause && cause.code === -32003) {
        this.#fault(
          failure('invalidState', 'AICode history changed. Reopen this thread to continue.').error,
        )
        return
      }
      this.#finish({
        status: 'failed',
        error: failure(
          'nativeFailure',
          'AICode prompt failed. Check the model connection and project diagnostics.',
        ).error,
      })
    }
  }

  #fault(error: HarnessError) {
    if (this.#closing) return
    this.#finish({ status: 'failed', error })
    this.#emit({ type: 'session.faulted', error })
    void this.close().catch(() => undefined)
  }

  #finish(outcome: TurnOutcome) {
    const active = this.#active
    if (!active) return
    this.#active = undefined
    this.#interactions.cancelAll()
    active.output.finish(outcome)
    const { input, turnId } = active.command
    // AICode only commits successful turns. Failed/cancelled turns consume no revision.
    if (outcome.status === 'succeeded' && this.#ref) {
      const nativeTurnRef = turnRef(this.#ref, this.#turns.length + 1)
      this.#turns.push({ nativeTurnRef, input, items: active.items, outcome, model: this.model })
      this.#emit({ type: 'turn.completed', turnId, outcome, nativeTurnRef })
    } else {
      this.#emit({ type: 'turn.completed', turnId, outcome, ephemeral: true })
    }
  }

  close() {
    if (!this.#closing) {
      this.#finish({ status: 'cancelled' })
      this.#channel.end()
      this.#closing = (this.#acp?.close() ?? Promise.resolve()).finally(this.release)
    }
    return this.#closing
  }
}
