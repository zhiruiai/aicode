import { addAbortListener, once } from 'node:events'
import type { Readable, Writable } from 'node:stream'
import type { Context } from 'cordis'
import { z } from 'zod'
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
const historyParams = z.strictObject({ name })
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

function dispatcher(
  ctx: Context,
  stop: AbortSignal,
  send: (packet: object) => void,
  defaultSession?: string,
) {
  let active: { id: Id; controller: AbortController } | undefined
  const { mask } = redactor()

  return async (packet: unknown) => {
    const parsed = envelope.safeParse(packet)
    if (!parsed.success) return error(null, -32600, 'Invalid request')
    const { id, method, params = {} } = parsed.data
    const reply = (result: unknown) =>
      id === undefined ? undefined : { jsonrpc: '2.0', id, result }
    try {
      switch (method) {
        case 'tools.list':
          noParams.parse(params)
          return reply(ctx.tools.specs().map((tool) => mask(tool.name)))
        case 'sessions.list':
          noParams.parse(params)
          return reply(ctx.sessions.list().map(({ name, turns }) => ({ name: mask(name), turns })))
        case 'sessions.history': {
          const { name } = historyParams.parse(params)
          return reply(
            ctx.sessions
              .history(name)
              .map(({ prompt, answer }) => ({ prompt: mask(prompt), answer: mask(answer) })),
          )
        }
        case 'sessions.fork': {
          const { source, target, revision } = forkParams.parse(params)
          ctx.sessions.fork(source, target, revision)
          return reply({ ok: true })
        }
        case 'cancel': {
          const target = cancelParams.parse(params).id
          const match =
            active &&
            !active.controller.signal.aborted &&
            (target === undefined || target === active.id)
          if (match) active?.controller.abort()
          return reply({ cancelled: !!match })
        }
        case 'run':
          break
        default:
          return error(id, -32601, 'Method not found')
      }
      const { prompt, session = defaultSession, timeoutMs } = runParams.parse(params)
      if (active) return error(id, -32001, 'Run in progress')
      const controller = new AbortController()
      const signal = AbortSignal.any([stop, controller.signal])
      const allowed = new Set(ctx.tools.specs().map((tool) => tool.name))
      const release = ctx.on('agent/event', (event, current) => {
        if (signal.aborted || id === undefined || session !== current || event.type === 'text')
          return
        const { type } = event
        const progress =
          type === 'step'
            ? {
                type,
                step: event.step,
                remaining: event.remaining,
                contextTokens: event.contextTokens,
              }
            : type === 'tools'
              ? { type, names: event.names.map((n) => (allowed.has(n) ? mask(n) : 'unknown')) }
              : { type, ok: event.ok }
        send({ jsonrpc: '2.0', method: 'agent/event', params: { id, event: progress } })
      })
      const timer = setTimeout(
        () => controller.abort(new DOMException('Timed out', 'TimeoutError')),
        timeoutMs,
      )
      active = { id, controller }
      try {
        const { answer, steps, usage, estimated } = await ctx.agent.run(prompt, { session, signal })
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
        clearTimeout(timer)
        release()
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
): Promise<void> {
  return serveJsonRpc(
    input,
    output,
    signal,
    (stop, send) => dispatcher(ctx, stop, send, defaultSession),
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
  options: { batch?: boolean; drainOnEof?: boolean } = {},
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
  async function receive(line: Buffer | undefined) {
    if (!line) return send(error(null, -32600, 'Request exceeds 1 MiB'))
    let packet: unknown
    try {
      packet = JSON.parse(decoder.decode(line))
    } catch {
      return send(error(null, -32700, 'Parse error'))
    }
    if (Array.isArray(packet)) {
      if (!options.batch || !packet.length || packet.length > 32)
        return send(error(null, -32600, 'Invalid batch'))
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
