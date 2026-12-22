import type { ChildProcess } from 'node:child_process'
import { addAbortListener, once } from 'node:events'
import { stripVTControlCharacters } from 'node:util'
import type { Context } from 'cordis'
import { z } from 'zod'
import { defineTool } from '../contracts.ts'
import { clip, errorText } from '../shared.ts'
import { confirm, type Approval } from './approval.ts'
import type { TerminalProcess } from './pty.ts'

declare module 'cordis' {
  interface Context {
    processes: {
      busy(signal?: AbortSignal): boolean
      session?: {
        busy(name: string): boolean
        stop(name: string): Promise<void>
      }
    }
  }
  interface Events {
    'process/exit'(signal: AbortSignal): void
    'process/session'(
      name: string,
      id: number,
      status: 'running' | 'completed' | 'failed' | 'stopped',
      code?: number | null,
    ): void
  }
}

// Both execution modes share cancellation, capture bounds and exit handling.
export function watch(
  child: ChildProcess | TerminalProcess,
  signal: AbortSignal | undefined,
  timeoutMs: number,
  terminate: () => void,
  background: boolean,
) {
  let output = ''
  let offset = 0
  let status = 'running'
  let stopped = false
  const exited = new AbortController()
  function append(chunk: string) {
    offset += chunk.length
    output = background ? (output + chunk).slice(-8192) : clip(output + chunk, 8192)
  }
  const pty = 'onData' in child
  if (pty) child.onData(append)
  else {
    for (const stream of [child.stdout, child.stderr])
      stream?.setEncoding('utf8').on('data', append)
    child.stdin?.on('error', () => child.stdin?.destroy())
  }
  const exit = pty
    ? new Promise<[number | null, number?]>((resolve) =>
        child.onExit(({ exitCode, signal }) => resolve([signal ? null : exitCode, signal])),
      )
    : once(child, 'close')
  const deadline = performance.now() + timeoutMs
  function stop(reason = 'stopped') {
    if (status !== 'running') return
    stopped = true
    status = reason
    terminate()
  }
  const timer = setTimeout(() => stop(`timed out after ${timeoutMs} ms`), timeoutMs).unref()
  const listener = signal && addAbortListener(signal, () => stop())
  const done = exit
    .then(([code, reason]) => {
      if (status === 'running') status = `exit ${code ?? reason}`
      return code as number | null
    })
    .finally(() => {
      clearTimeout(timer)
      listener?.[Symbol.dispose]()
      exited.abort()
    })
  return {
    send(input?: string) {
      if (exited.signal.aborted || status !== 'running') throw Error('Process input closed')
      if (pty) {
        if (!input) throw Error('PTY has no independent stdin. Send an exit key or stop the job.')
        return child.write(input)
      }
      const stdin = child.stdin
      if (!stdin?.writable) throw Error('Process input closed')
      if (!input) stdin.end()
      else if (stdin.writableNeedDrain) throw Error('Process input busy')
      else stdin.write(input)
    },
    stop,
    done,
    get stopped() {
      return stopped
    },
    get closed() {
      return exited.signal.aborted
    },
    exited: exited.signal,
    report(from = 0, waited = false) {
      if (!background) return `${status}\n${output}`.trimEnd()
      const start = from - (offset - output.length)
      const marker = start < 0 ? '[…truncated…]\n' : ''
      const text = output.slice(Math.max(0, start))
      const state = stopped && !exited.signal.aborted ? 'stopping' : status
      const time =
        waited && state === 'running'
          ? ' remainingMs=' + Math.max(0, Math.ceil(deadline - performance.now()))
          : ''
      return `${state} offset=${offset}${time}\n${marker}${pty ? stripVTControlCharacters(text) : text}`
    },
  }
}

export function processes(ctx: Context, approve?: Approval<readonly string[]>, sessions = false) {
  type Job = ReturnType<typeof watch>
  // An active turn owns jobs by signal. Only a committed turn can hand a job
  // back to its session ID. Names may be reused and forks have distinct IDs.
  type Entry = { owner: AbortSignal | number; job: Job; keep: boolean }
  const jobs = new Map<number, Entry>()
  const turns = new WeakMap<AbortSignal, { name: string; id?: number; abort: Disposable }>()
  const dirty = new WeakSet<AbortSignal>()
  let next = 0
  function find(id: number, signal: AbortSignal) {
    const entry = jobs.get(id)
    if (entry?.owner !== signal) throw Error('Unknown process for this task')
    return entry.job
  }
  async function settle(signal?: AbortSignal) {
    const closing = []
    for (const entry of jobs.values()) {
      if (signal && (entry.owner !== signal || (entry.keep && !signal.aborted))) continue
      entry.job.stop()
      closing.push(entry.job.done)
    }
    await Promise.allSettled(closing)
  }
  if (sessions) {
    ctx.on('agent/open', (signal, { session }) => {
      if (!session) return
      const id = ctx.sessions.identity(session)
      for (const entry of jobs.values()) if (entry.owner === id) entry.owner = signal
      const abort = addAbortListener(signal, () => void settle(signal))
      turns.set(signal, { name: session, id, abort })
    })
    ctx.on('agent/finish', (signal, success) => {
      const turn = turns.get(signal)
      if (!turn) return
      turns.delete(signal)
      turn.abort[Symbol.dispose]()
      const id = success && !signal.aborted ? ctx.sessions.identity(turn.name) : undefined
      for (const [key, entry] of jobs) {
        if (entry.owner !== signal || !entry.keep) continue
        if (id !== undefined && (turn.id === undefined || turn.id === id)) entry.owner = id
        else {
          entry.job.stop()
          const remove = () => jobs.delete(key)
          void entry.job.done.then(remove, remove)
        }
      }
    })
  }
  function sessionJobs(name: string) {
    const id = ctx.sessions.identity(name)
    return Array.from(jobs.values()).filter(
      ({ owner, job, keep }) =>
        keep &&
        !job.closed &&
        (typeof owner === 'number' ? owner === id : turns.get(owner)?.name === name),
    )
  }
  ctx.provide('processes', {
    session: sessions
      ? {
          busy: (name) => sessionJobs(name).length > 0,
          async stop(name) {
            await Promise.allSettled(
              sessionJobs(name).map(({ job }) => {
                job.stop()
                return job.done
              }),
            )
          },
        }
      : undefined,
    busy: (signal) =>
      Array.from(jobs.values()).some(
        (entry) => (!signal || entry.owner === signal) && !entry.job.closed,
      ),
  })
  ctx.on('agent/settle', async (signal, phase) => {
    await settle(signal)
    if (phase === 'close') {
      for (const [id, entry] of jobs)
        if (entry.owner === signal && (!entry.keep || signal.aborted)) jobs.delete(id)
    } else if (dirty.delete(signal)) {
      // A job can change files after the last tool batch, including during streaming.
      await ctx.tools.batch([], signal)
    }
  })
  ctx.effect(() => () => settle())
  const id = z.int().positive()
  const logs = defineTool({
    name: 'processLog',
    directOnly: true,
    description:
      'Read merged stdout/stderr. Reuse offset for new output. Optional wait for exit.' +
      (sessions ? ' Omit id to list jobs in this session.' : ''),
    access: 'read',
    schema: z.strictObject({
      id: sessions ? id.optional() : id,
      offset: z.int().nonnegative().default(0),
      waitMs: z.int().min(0).max(30000).default(0),
    }),
    async run({ id, offset, waitMs }, { signal }) {
      if (id === undefined) {
        const rows = []
        for (const [id, entry] of jobs)
          if (entry.owner === signal)
            rows.push({ id, session: entry.keep, closed: entry.job.closed })
        return JSON.stringify(rows)
      }
      const job = find(id, signal)
      if (waitMs && !job.closed) {
        // Racing job.done on every poll would retain expired waits until the job exits.
        const { promise, resolve } = Promise.withResolvers<void>()
        using _timer = setTimeout(resolve, waitMs).unref()
        using _cancel = addAbortListener(signal, () => resolve())
        using _exit = addAbortListener(job.exited, () => resolve())
        await promise
        signal.throwIfAborted()
      }
      if (job.closed) await job.done
      return job.report(offset, waitMs > 0)
    },
  })
  const manage = defineTool({
    name: 'manageProcess',
    description: 'Send literal stdin, close stdin (end), or stop a background job.',
    access: 'exec',
    schema: z.strictObject({
      id,
      action: z.enum(['send', 'end', 'stop']),
      input: z.string().max(4096).optional(),
    }),
    async run({ id, action, input }, { signal }) {
      const job = find(id, signal)
      if (action === 'send' ? !input : input !== undefined) throw Error('Only send requires input')
      if (approve)
        await confirm(
          approve,
          ['process:' + action, String(id), ...(input ? [input] : [])],
          signal,
          'Process action denied',
        )
      if (action === 'stop') {
        job.stop()
        await job.done
        return job.report()
      }
      job.send(input)
      return 'Queued.'
    },
  })
  return {
    sessions,
    tools: [logs, manage],
    checkSession(signal: AbortSignal) {
      if (!turns.has(signal) || ctx.bail('verification/current'))
        throw Error('Session jobs need an active session without --verify')
    },
    reserve() {
      if (jobs.size < 8) return
      for (const [id, entry] of jobs) if (entry.job.closed) return jobs.delete(id)
      throw Error('Stop a background job first (limit 8)')
    },
    track(job: Job, signal: AbortSignal, keep: boolean) {
      const id = ++next
      const entry: Entry = { owner: signal, job, keep }
      jobs.set(id, entry)
      const session = keep && turns.get(signal)?.name
      if (session) {
        ctx.emit('process/session', session, id, 'running')
        void job.done
          .then(
            (code) =>
              ctx.emit(
                'process/session',
                session,
                id,
                job.stopped ? 'stopped' : code === 0 ? 'completed' : 'failed',
                code,
              ),
            () => ctx.emit('process/session', session, id, 'failed'),
          )
          .catch((error) => ctx.logger.warn(errorText(error)))
      }
      void job.done
        .finally(() => {
          if (typeof entry.owner === 'number') return
          dirty.add(entry.owner)
          ctx.emit('process/exit', entry.owner)
        })
        .catch((error) => ctx.logger.warn(errorText(error)))
      return (
        `Started id=${id}. ` +
        (keep ? 'Available in this session until timeout or stop.' : 'Stops when this task ends.')
      )
    },
  }
}
