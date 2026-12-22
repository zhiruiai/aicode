import type {
  HostCommandExecutionItem,
  HostEvent,
  HostItemOutcome,
  HostItemSnapshot,
  HostSubagentDelegationItem,
  HostSubagentState,
} from '@codexhost/harness-adapter'
import { hostItemIdSchema, type HostTurnId } from '@codexhost/shared-contracts'
import type { Settings } from './configuration.js'
import type { Update } from './transcript.js'

type Turn = { command: { turnId: HostTurnId }; items: HostItemSnapshot[] }
type Job = { item: HostCommandExecutionItem; turnId: HostTurnId; items: HostItemSnapshot[] }

function failed(message: string): HostItemOutcome {
  return { status: 'failed', error: { code: 'nativeFailure', message, retryable: false } }
}

// Keep ownership of a detached command on the originating turn, even during later prompts.
export class Activity {
  readonly #jobs = new Map<number, Job>()
  readonly #workers = new Map<string, HostSubagentDelegationItem>()
  constructor(private readonly emit: (event: HostEvent) => void) {}

  get busy() {
    return this.#jobs.size > 0
  }

  update({ update }: Update, active: Turn | undefined, settings: Settings) {
    if (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update')
      return false
    const job = update._meta?.['aicode/sessionProcess']
    if (job && typeof job === 'object' && 'id' in job && 'status' in job) {
      const { id, status } = job
      if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1) return true
      if (status === 'running') {
        if (!active || this.#jobs.has(id)) return true
        const {
          command: { turnId },
          items,
        } = active
        const item: HostCommandExecutionItem = {
          type: 'commandExecution',
          itemId: hostItemIdSchema.parse(turnId + ':process:' + id),
          command: 'AICode · 会话后台进程 #' + id,
        }
        this.#jobs.set(id, { item, turnId, items })
        this.emit({ type: 'item.started', turnId, item })
      } else {
        const code =
          'code' in job && typeof job.code === 'number' && Number.isInteger(job.code)
            ? job.code
            : null
        this.#completeJob(
          id,
          status === 'completed' && code === 0
            ? { status: 'succeeded' }
            : status === 'stopped'
              ? { status: 'cancelled' }
              : failed('Background command failed'),
          code,
        )
      }
      return true
    }
    const worker = update._meta?.['aicode/worker']
    if (
      !active ||
      !worker ||
      typeof worker !== 'object' ||
      !('index' in worker && 'role' in worker && 'status' in worker)
    )
      return false
    const { index, role, status } = worker
    if (
      typeof index !== 'number' ||
      !Number.isInteger(index) ||
      index < 0 ||
      index > 2 ||
      (role !== 'research' && role !== 'review' && role !== 'implement') ||
      (status !== 'running' && status !== 'done' && status !== 'failed')
    )
      return true
    const { turnId } = active.command
    const key = update.toolCallId + ':' + index
    const child: HostSubagentState = {
      subagentId: key,
      description: role + ' #' + (index + 1),
      role,
      model: settings.model.id,
      reasoningEffort: settings.thinkingOptionId,
      background: false,
      status: status === 'done' ? 'completed' : status,
    }
    const item: HostSubagentDelegationItem = {
      type: 'subagentDelegation',
      itemId: hostItemIdSchema.parse(turnId + ':worker:' + key),
      operation: 'spawn',
      subagents: [child],
    }
    if (!this.#workers.has(key)) this.emit({ type: 'item.started', turnId, item })
    else
      this.emit({
        type: 'item.updated',
        turnId,
        itemId: item.itemId,
        update: { type: 'subagents.replace', subagents: item.subagents },
      })
    if (status === 'running') this.#workers.set(key, item)
    else {
      this.#workers.delete(key)
      const outcome: HostItemOutcome =
        status === 'done' ? { status: 'succeeded' } : failed('Worker failed')
      const snapshot = { item, outcome }
      active.items.push(snapshot)
      this.emit({ type: 'item.completed', turnId, snapshot })
    }
    return true
  }

  #completeJob(id: number, outcome: HostItemOutcome, exitCode: number | null = null) {
    const job = this.#jobs.get(id)
    if (!job) return
    this.#jobs.delete(id)
    const snapshot = { item: { ...job.item, exitCode }, outcome }
    job.items.push(snapshot)
    this.emit({ type: 'item.completed', turnId: job.turnId, snapshot })
  }

  finish({ command: { turnId }, items }: Turn, outcome: HostItemOutcome) {
    for (const item of this.#workers.values()) {
      const subagents = item.subagents.map((child) => ({
        ...child,
        status: 'interrupted' as const,
      }))
      const snapshot = { item: { ...item, subagents }, outcome: { status: 'cancelled' as const } }
      items.push(snapshot)
      this.emit({ type: 'item.completed', turnId, snapshot })
    }
    this.#workers.clear()
    for (const [id, job] of this.#jobs) {
      if (job.turnId !== turnId) continue
      if (outcome.status === 'succeeded')
        this.emit({ type: 'item.detached', turnId, itemId: job.item.itemId })
      else this.#completeJob(id, outcome)
    }
  }

  close() {
    for (const id of this.#jobs.keys()) this.#completeJob(id, { status: 'cancelled' })
  }
}
