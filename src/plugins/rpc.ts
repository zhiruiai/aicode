import { addAbortListener, once } from 'node:events'
import type { Readable, Writable } from 'node:stream'
import type { Context } from 'cordis'
import { z } from 'zod'
import type { ModelSelection } from './model/index.ts'
import { maxBytes } from './stdio.ts'
import { redactor } from './redaction.ts'
export { redactor }

const id = z.union([z.string().max(256), z.int(), z.null()]).optional()
type Id = z.output<typeof id>
const envelope = z.object({
  jsonrpc: z.literal('2.0'),
  id,
  method: z.string(),
  params: z.unknown().optional(),
})
const name = z
  .string()
  .max(256)
  .refine((value) => !!value.trim() && !value.includes('\0') && value.isWellFormed())
const runParams = z.strictObject({
  prompt: z.string().refine((text) => !!text.trim() && text.isWellFormed()),
  session: name.optional(),
  timeoutMs: z.int().min(1).max(3_600_000).default(600_000),
})
const noParams = z.strictObject({})
const cancelParams = z.strictObject({ id })
const steerParams = z.strictObject({ id: id.unwrap(), prompt: runParams.shape.prompt.max(32768) })
const sessionParams = z.strictObject({ name })
const compactParams = sessionParams.extend({
  instructions: z.string().max(1000).optional(),
  timeoutMs: runParams.shape.timeoutMs,
})
const followParams = steerParams.extend({ timeoutMs: runParams.shape.timeoutMs })
const historyParams = sessionParams.extend({
  offset: z.int().nonnegative().optional(),
  limit: z.int().min(1).max(32).default(32),
})
const forkParams = z.strictObject({
  source: name,
  target: name,
  revision: z.int().positive().optional(),
})

function error(id: Id, code: number, message: string, data?: object) {
  return id === undefined ? undefined : { jsonrpc: '2.0', id, error: { code, message, data } }
}
export { error as rpcError, id as rpcId }

// The limit applies to bytes before decoding. Discard oversized frames
// through their next LF, then resume with a clean decoder.
async function* frames(input: Readable) {
  const line = Buffer.allocUnsafe(maxBytes)
  let size = 0
  for await (const part of input) {
    const chunk = Buffer.isBuffer(part) ? part : Buffer.from(part)
    for (let start = 0; start < chunk.length;) {
      const lf = chunk.indexOf(10, start)
      const end = lf < 0 ? chunk.length : lf
      if (size + end - start <= maxBytes) chunk.copy(line, size, start, end)
      size += end - start
      if (lf < 0) break
      yield size > maxBytes ? undefined : line.subarray(0, size)
      size = 0
      start = end + 1
    }
  }
  if (size) yield size > maxBytes ? undefined : line.subarray(0, size)
}

// Both RPC transports confirm input only on the step that consumes it. A
// cancelled turn or a final answer can leave even staged input unconsumed.
export function steeringQueue() {
  const entries: { prompt: string; accept: (taken: boolean) => void }[] = []
  let staged = 0
  return {
    get length() {
      return entries.length
    },
    offer(prompt: string) {
      if (entries.length >= 8) return
      const { promise, resolve } = Promise.withResolvers<boolean>()
      entries.push({ prompt, accept: resolve })
      return promise
    },
    take() {
      if (!entries.length) return
      staged = entries.length
      return entries.map((entry) => entry.prompt).join('\n\n')
    },
    confirm() {
      if (!staged) return
      for (const entry of entries.splice(0, staged)) entry.accept(true)
      staged = 0
    },
    clear(all = false) {
      if (all) staged = 0
      const removed = entries.splice(staged)
      for (const entry of removed) entry.accept(false)
      return removed.length
    },
  }
}

type RpcModels = Pick<ModelSelection, 'snapshot' | 'select' | 'think'>
interface ActiveRun {
  method: 'run' | 'sessions.compact'
  id: Id
  controller: AbortController
  session?: string
  modelName?: string
  queue: ReturnType<typeof steeringQueue>
  step?: { step: number; remaining: number; contextTokens: number }
}

function dispatcher(
  ctx: Context,
  stop: AbortSignal,
  send: (packet: object) => void,
  defaultSession?: string,
  models?: RpcModels,
) {
  let active: ActiveRun | undefined
  const waiting: { id: Id; start(): void; cancel(): void }[] = []
  function clearWaiting() {
    for (const item of waiting.splice(0)) item.cancel()
  }
  const { mask } = redactor()
  // Other configured providers may have suggested models. Expose only explicit choices.
  const startup = models?.snapshot()
  const available = startup
    ? [...new Set([startup.current, ...startup.scope])].filter((id) => id && mask(id) === id)
    : []

  return async function dispatch(packet: unknown): Promise<object | undefined> {
    const parsed = envelope.safeParse(packet)
    if (!parsed.success) return error(null, -32600, 'Invalid request')
    const { id, method, params = {} } = parsed.data
    const reply = (result: unknown) =>
      id === undefined ? undefined : { jsonrpc: '2.0', id, result }
    try {
      switch (method) {
        case 'models.list':
        case 'models.select':
        case 'models.think': {
          if (!models) return error(id, -32601, 'Method not found')
          if (method === 'models.list') noParams.parse(params)
          else if (active) return error(id, -32001, 'Run in progress')
          else if (method === 'models.select') {
            const { model } = z.strictObject({ model: z.enum(available) }).parse(params)
            models.select(model)
          } else {
            const { level } = z
              .strictObject({ level: z.enum(models.snapshot().levels) })
              .parse(params)
            models.think(level)
          }
          const { current, thinking, levels } = models.snapshot()
          return reply({ current: mask(current), available, thinking, levels })
        }
        case 'tools.list':
          noParams.parse(params)
          return reply(ctx.tools.specs().map((tool) => mask(tool.name)))
        case 'sessions.list':
          noParams.parse(params)
          return reply(ctx.sessions.list().map(({ name, turns }) => ({ name: mask(name), turns })))
        case 'sessions.usage':
          return reply(ctx.sessions.usage(sessionParams.parse(params).name))
        case 'sessions.tree': {
          const { name } = sessionParams.parse(params)
          return reply(
            ctx.sessions.tree(name).map(({ name, parent, turns, revision, point }) => ({
              name: mask(name),
              parent: parent && mask(parent),
              turns,
              revision,
              point,
            })),
          )
        }
        case 'sessions.history': {
          const { name, offset, limit } = historyParams.parse(params)
          const page =
            offset === undefined
              ? ctx.sessions.history(name).slice(-limit)
              : ctx.sessions.range(name, offset, limit)
          return reply(
            page.map(({ prompt, answer }) => ({ prompt: mask(prompt), answer: mask(answer) })),
          )
        }
        case 'sessions.fork': {
          const { source, target, revision } = forkParams.parse(params)
          ctx.sessions.fork(source, target, revision)
          return reply({ ok: true })
        }
        case 'run.status': {
          noParams.parse(params)
          if (!active) return reply({ running: false })
          return reply({
            running: true,
            method: active.method,
            id: typeof active.id === 'string' ? mask(active.id) : active.id,
            session: active.session && mask(active.session),
            model: active.modelName && mask(active.modelName),
            cancelling: active.controller.signal.aborted,
            queued: active.queue.length,
            followUps: waiting.length,
            ...active.step,
          })
        }
        case 'followUp': {
          const { id: target, prompt, timeoutMs } = followParams.parse(params)
          if (id == null || id === target || waiting.some((item) => item.id === id))
            return error(id, -32602, 'Use a unique follow-up ID')
          if (
            active?.method !== 'run' ||
            active.id !== target ||
            !active.session ||
            active.controller.signal.aborted
          )
            return error(id, -32004, 'No matching session run')
          if (waiting.length >= 8) return error(id, -32003, 'Follow-up queue full')
          const { session } = active
          return new Promise((resolve) => {
            waiting.push({
              id,
              start: () =>
                resolve(
                  dispatch({
                    jsonrpc: '2.0',
                    id,
                    method: 'run',
                    params: { prompt, session, timeoutMs },
                  }),
                ),
              cancel: () => resolve(error(id, -32800, 'Follow-up cancelled')),
            })
          })
        }
        case 'queue.clear': {
          const { id: target } = cancelParams.required().parse(params)
          if (active?.method !== 'run' || active.id !== target) return reply({ cleared: 0 })
          const cleared = active.queue.clear() + waiting.length
          clearWaiting()
          return reply({ cleared })
        }
        case 'steer': {
          const { id: target, prompt } = steerParams.parse(params)
          if (active?.method !== 'run' || active.id !== target || active.controller.signal.aborted)
            return reply({ accepted: false })
          const promise = active.queue.offer(prompt)
          if (!promise) return error(id, -32003, 'Steering queue full')
          return reply({ accepted: await promise })
        }
        case 'cancel': {
          const target = cancelParams.parse(params).id
          const index = waiting.findIndex((item) => item.id === target)
          if (index >= 0) {
            waiting.splice(index, 1)[0]!.cancel()
            return reply({ cancelled: true })
          }
          const match =
            active &&
            !active.controller.signal.aborted &&
            (target === undefined || target === active.id)
          if (match) active?.controller.abort()
          return reply({ cancelled: !!match })
        }
        case 'sessions.compact':
        case 'run':
          break
        default:
          return error(id, -32601, 'Method not found')
      }
      const task = method === 'run' ? runParams.parse(params) : compactParams.parse(params)
      const session = 'name' in task ? task.name : (task.session ?? defaultSession)
      if (active) return error(id, -32001, 'Run in progress')
      const controller = new AbortController()
      const signal = AbortSignal.any([stop, controller.signal])
      const allowed = new Set(ctx.tools.specs().map((tool) => tool.name))
      const run: ActiveRun = {
        method,
        id,
        controller,
        session,
        queue: steeringQueue(),
        modelName: models?.snapshot().current,
      }
      let succeeded = false
      const release = ctx.on('agent/event', (event, current) => {
        if (signal.aborted || id === undefined || session !== current || event.type === 'text')
          return
        const { type } = event
        let progress
        if (type === 'step') {
          const { step, remaining, contextTokens } = event
          run.step = { step, remaining, contextTokens }
          run.queue.confirm()
          progress = { type, ...run.step }
        } else if (type === 'tools') {
          progress = { type, names: event.names.map((n) => (allowed.has(n) ? mask(n) : 'unknown')) }
        } else progress = { type, ok: event.ok }
        send({ jsonrpc: '2.0', method: 'agent/event', params: { id, event: progress } })
      })
      const timer = setTimeout(
        () => controller.abort(new DOMException('Timed out', 'TimeoutError')),
        task.timeoutMs,
      )
      active = run
      try {
        if ('name' in task) {
          const result = await ctx.agent.compact(task.name, {
            instructions: task.instructions,
            signal,
            mask,
          })
          return reply({ ...result, text: mask(result.text) })
        }
        const { answer, steps, usage, estimated } = await ctx.agent.run(task.prompt, {
          session,
          signal,
          modelName: run.modelName,
          steer: run.queue.take,
        })
        succeeded = true
        return reply({ answer: mask(answer), steps, usage, estimated })
      } catch (cause) {
        if (
          signal.reason?.name === 'TimeoutError' ||
          (cause instanceof Error && cause.name === 'TimeoutError')
        )
          return error(id, -32002, 'Run timed out')
        return signal.aborted ? error(id, -32800, 'Run cancelled') : error(id, -32000, 'Run failed')
      } finally {
        active = undefined
        run.queue.clear(true)
        clearTimeout(timer)
        release()
        if (succeeded && !signal.aborted) waiting.shift()?.start()
        else clearWaiting()
      }
    } catch (cause) {
      return cause instanceof z.ZodError
        ? error(id, -32602, 'Invalid params')
        : error(id, -32603, 'Operation failed')
    }
  }
}

/** Serve one dedicated context. EOF drains the active task. Disconnect or abort cancels it. */
export async function serveRpc(
  ctx: Context,
  input: Readable,
  output: Writable,
  signal: AbortSignal,
  defaultSession?: string,
  models?: RpcModels,
): Promise<void> {
  return serveJsonRpc(
    input,
    output,
    signal,
    (stop, send) => dispatcher(ctx, stop, send, defaultSession, models),
    { batch: true, drainOnEof: true },
  )
}

/** Bounded UTF-8 JSON lines. Keep reading during requests for cancellation and reverse RPC. */
export async function serveJsonRpc(
  input: Readable,
  output: Writable,
  signal: AbortSignal,
  connect: (
    stop: AbortSignal,
    send: (packet: object) => void,
  ) => (packet: unknown) => Promise<object | undefined>,
  options: {
    batch?: boolean
    drainOnEof?: boolean
    invalid?: (message: string) => object
    eof?: () => void
  } = {},
): Promise<void> {
  const disconnected = new AbortController()
  const stop = AbortSignal.any([signal, disconnected.signal])
  const close = () => disconnected.abort()
  const closed = Promise.withResolvers<void>()
  using _abort = addAbortListener(stop, () => {
    closed.resolve()
    input.destroy()
  })
  output.on('error', close)
  output.on('close', close)
  let flushed = Promise.resolve()
  function send(value: object | undefined) {
    if (!value || stop.aborted) return
    if (output.writableLength > 4 * maxBytes) return close()
    const ack = Promise.withResolvers<void>()
    flushed = ack.promise
    output.write(JSON.stringify(value) + '\n', (err) => {
      if (err) close()
      ack.resolve()
    })
  }
  const dispatch = connect(stop, send)
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const invalid = (code: number, message: string) =>
    options.invalid?.(message) ?? error(null, code, message)
  async function receive(line: Buffer | undefined) {
    if (!line) return send(invalid(-32600, 'Request exceeds 1 MiB'))
    let packet: unknown
    try {
      packet = JSON.parse(decoder.decode(line))
    } catch {
      return send(invalid(-32700, 'Parse error'))
    }
    if (Array.isArray(packet)) {
      if (!options.batch || !packet.length || packet.length > 32)
        return send(invalid(-32600, 'Invalid batch'))
      const replies = (await Promise.all(packet.map(dispatch))).filter(Boolean)
      if (replies.length) send(replies)
    } else {
      send(await dispatch(packet))
    }
  }
  const pending = new Set<Promise<void>>()
  try {
    for await (const line of frames(input)) {
      if (stop.aborted) break
      // Do not block the reader on a run: the next line may be its cancellation.
      const task = receive(line)
        .catch(close)
        .finally(() => pending.delete(task))
      pending.add(task)
      if (output.writableNeedDrain) await once(output, 'drain', { signal: stop })
    }
    options.eof?.()
    if (!options.drainOnEof) close()
    await Promise.all(pending)
    await Promise.race([flushed, closed.promise])
  } catch (cause) {
    if (!stop.aborted) throw cause
  } finally {
    close()
    await Promise.allSettled(pending)
    output.off('error', close)
    output.off('close', close)
  }
}
