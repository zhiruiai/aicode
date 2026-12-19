import { randomUUID } from 'node:crypto'
import { addAbortListener } from 'node:events'
import type { Context } from 'cordis'
import { z } from 'zod'
import type { AgentEvent, Result } from '../agent.ts'
import type { Plugin } from '../../core/index.ts'
import type { FileApproval } from '../workspace/index.ts'
import { clip, errorText } from '../../shared.ts'
import { redactor } from '../redaction.ts'
import { type Feedback, observeChecks } from '../feedback.ts'
import { commandPreview } from '../terminal.ts'
import { serve, HttpError } from './http.ts'

export interface WebOptions {
  root: string
  model: string
  access: string
  persistent: boolean
  contextTokens?: number
}
export type WebEvent =
  | AgentEvent
  | { type: 'approval'; title: string; detail: string; id: string }
  | { type: 'worker'; index: number; role: string; status: string }
  | Feedback
  | { type: 'error'; message: string }
  | ({ type: 'done'; ms: number } & Result)
type Review = { id: string; resolve: (ok: boolean) => void }
type Connection = {
  cancel: AbortController
  send: (v: WebEvent) => void
  mask: (text: string) => string
  review?: Review
}
const sessionFields = { session: z.string(), revision: z.int().nonnegative() }
const command = z.strictObject({
  ...sessionFields,
  changeId: z.int().positive().optional(),
  line: z
    .string()
    .max(320)
    .regex(/^\/(?:new|fork|switch|undo)(?: [^\p{Cc}]+)?$/u),
})
const decision = z.strictObject({ id: z.string(), accept: z.boolean() })
const run = z.strictObject({ ...sessionFields, prompt: z.string().trim().min(1).max(32768) })

function state(ctx: Context, options: WebOptions) {
  const session = ctx.dialog.name
  const history = ctx.get('history')
  const { mask } = redactor()
  const sessions = ctx.sessions.list()
  const revision = ctx.sessions.revision(session)
  const changes = history?.list(50)
  const undo = changes?.find((c) => c.status === 'applied') ?? history?.list(1, 'applied')[0]
  return {
    ...options,
    session,
    revision,
    sessions,
    turns: ctx.sessions
      .history(session)
      .map(({ prompt, answer }) => ({ prompt: mask(prompt), answer: mask(answer) })),
    tools: ctx.tools.specs().map((t) => t.name),
    changes,
    undo,
  }
}
export type WebState = ReturnType<typeof state> & { busy: boolean }

export function web(options: WebOptions) {
  let current: Connection | undefined
  let host: Context | undefined
  let server: Awaited<ReturnType<typeof serve>> | undefined
  let locked = false
  const plugin: Plugin = {
    name: 'web',
    inject: ['dialog', 'agent', 'sessions', 'tools'],
    apply(ctx) {
      host = ctx
      const emit = (item: WebEvent) => current?.send(item)
      ctx.on('agent/event', (event, session) => {
        if (session === ctx.dialog.name) emit(event)
      })
      ctx.on('team/progress', (index, role, status) =>
        emit({ type: 'worker', index, role, status }),
      )
      observeChecks(ctx, (text) => current?.mask(text) ?? '', emit)
      ctx.effect(() => async () => {
        current?.cancel.abort()
        host = undefined
        await server?.close()
      })
    },
  }
  async function ask(title: string, detail: string, signal: AbortSignal) {
    const connection = current
    if (!connection || connection.review || signal.aborted) return false
    const { promise, resolve } = Promise.withResolvers<boolean>()
    const id = randomUUID()
    connection.review = { id, resolve }
    using _listener = addAbortListener(signal, () => resolve(false))
    try {
      connection.send({ type: 'approval', title, detail, id })
      return await promise
    } finally {
      connection.review = undefined
    }
  }
  const approveFile: FileApproval = (change, signal) =>
    ask(change.kind + ' · ' + change.path, change.diff, signal)
  const approveCommand = (argv: readonly string[], signal: AbortSignal) =>
    ask('执行操作', commandPreview(argv), signal)
  async function listen() {
    const ctx = host
    if (!ctx || server || locked) throw Error('Mount one web instance per dedicated context')
    locked = true
    try {
      server = await serve(async (path, body, res) => {
        if (path === '/state') return { ...state(ctx, options), busy: locked }
        if (path === '/decision') {
          const { id, accept } = decision.parse(body)
          if (!current?.review || current.review.id !== id) throw new HttpError(409, '审批已失效')
          current.review.resolve(accept)
          current.review = undefined
          return
        }
        if (res.destroyed) return
        if (locked) throw new HttpError(409, '有任务正在进行')
        locked = true
        try {
          const verify = (session: string, revision: number) => {
            if (session !== ctx.dialog.name || revision !== ctx.sessions.revision(session))
              throw new HttpError(409, '当前会话已更新，请核对后重试')
          }
          if (path === '/command') {
            const { line, session, changeId, revision } = command.parse(body)
            verify(session, revision)
            if (line.startsWith('/undo')) {
              const history = ctx.get('history')
              if (!history || !changeId) throw new HttpError(409, '变更记录已更新，请刷新')
              try {
                await history.undo(changeId)
              } catch (error) {
                throw new HttpError(409, clip(errorText(error), 400))
              }
              return
            }
            try {
              await ctx.dialog.command(line)
            } catch (error) {
              throw new HttpError(400, clip(errorText(error), 400))
            }
            return
          }
          if (path !== '/run') throw new HttpError(404, 'Unknown action')
          const { prompt, session, revision } = run.parse(body)
          verify(session, revision)
          const cancel = new AbortController()
          const start = Date.now()
          const filter = redactor()
          const send = (item: WebEvent) => {
            if (res.destroyed || res.writableEnded) return
            if (res.writableLength > 2 * 1024 * 1024) {
              cancel.abort()
              return
            }
            if (item.type === 'text') item = { ...item, text: filter.chunk(item.text) }
            else {
              const tail = filter.chunk()
              if (tail) res.write(JSON.stringify({ type: 'text', text: tail }) + '\n')
              if (item.type === 'done') item = { ...item, answer: filter.mask(item.answer) }
              if (item.type === 'error') item = { ...item, message: filter.mask(item.message) }
            }
            res.write(JSON.stringify(item) + '\n')
          }
          current = { cancel, send, mask: filter.mask }
          res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8')
          res.flushHeaders()
          res.once('close', () => cancel.abort())
          try {
            const result = await ctx.agent.run(prompt, {
              session: ctx.dialog.name,
              signal: cancel.signal,
            })
            send({ type: 'done', ...result, ms: Date.now() - start })
          } catch (error) {
            send({
              type: 'error',
              message: cancel.signal.aborted ? '已停止任务' : clip(errorText(error), 1500),
            })
          } finally {
            current = undefined
            res.end()
          }
          return undefined
        } finally {
          locked = false
        }
      })
      if (!host) {
        await server.close()
        throw Error('Web host closed')
      }
      return server.url
    } finally {
      locked = false
    }
  }
  return { plugin, approveFile, approveCommand, listen }
}
