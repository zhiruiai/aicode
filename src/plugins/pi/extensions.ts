import { addAbortListener } from 'node:events'
import { readFile, realpath, stat } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { z } from 'zod'
import type { ImageAttachment } from '../../contracts.ts'
import type { Plugin } from '../../core/index.ts'
import { toolArgs } from '../../shared.ts'
import { validateImages } from '../images.ts'
import type { ModelSelection } from '../model/index.ts'
import { redactor } from '../redaction.ts'
import { events, imageBlocks, modelInfo, type PiEvent } from './events.ts'
import { branch } from './history.ts'
import { providerRegistry } from './providers.ts'
import { preview, terminal, type Renderers } from './terminal.ts'
import { maskedJson, type PiUI, type Send } from './ui.ts'

type Handler = (event: object, context: object) => unknown
type Content = { type: string; text?: string }[]
const textOf = (content: Content) =>
  content
    .filter((item) => item.type === 'text')
    .map((item) => item.text)
    .join('\n')
const streamHooks = [
  'turn_start',
  'turn_end',
  'message_start',
  'message_update',
  'message_end',
  'tool_execution_start',
  'tool_execution_update',
  'tool_execution_end',
  'agent_end',
]
type Command = { description?: string; handler: (args: string, context: object) => unknown }
type Definition = Renderers & {
  description: string
  parameters: Record<string, unknown>
  execute: (
    id: string,
    args: unknown,
    signal: AbortSignal,
    update: (result: unknown) => void,
    context: object,
  ) => Promise<{ content: Content; isError?: boolean }>
}
type Session = ReturnType<typeof branch>
type Selection = { current: string; thinking: string }
interface Bridge {
  registeredModels: readonly string[]
  start(session: Session | (() => string), signal: AbortSignal): Promise<void>
  commands(): object[]
  command(prompt: string): ((signal: AbortSignal) => Promise<void>) | undefined
  before(type: string, fields: object, signal: AbortSignal): Promise<boolean>
  notify(event: PiEvent, signal?: AbortSignal): Promise<void>
  selection?(previous: Selection, next: Selection, cycle: boolean): Promise<void>
  input?(
    text: string,
    images: readonly ImageAttachment[] | undefined,
    signal: AbortSignal,
    streamingBehavior?: 'steer' | 'followUp',
  ): Promise<{ text: string; images?: ImageAttachment[] } | undefined>
  stream?(
    route: string,
    prompt: string,
    images: readonly ImageAttachment[] | undefined,
    signal: AbortSignal,
    send?: Send,
  ): ReturnType<typeof events>
}
declare module 'cordis' {
  interface Context {
    piExtensions: Bridge
  }
}

async function entries(path: string) {
  const root = await realpath(path)
  if ((await stat(root)).isFile()) return [root]
  const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
  const names = z.array(z.string()).min(1).max(64).parse(manifest.pi?.extensions)
  return Promise.all(
    names.map(async (name) => {
      const file = await realpath(join(root, name))
      const local = relative(root, file)
      if (!local || isAbsolute(local) || local.startsWith('..' + sep))
        throw Error('Extension escapes package')
      return file
    }),
  )
}

/** Explicit trusted imports only. Pi factory functions run with Node privileges just like Cordis plugins. */
export function piExtensions(
  root: string,
  paths: readonly string[],
  driver?: PiUI | 'tui',
  models?: ModelSelection,
): Plugin {
  const rpc = driver === 'tui' ? undefined : driver
  return {
    name: 'pi-extensions',
    inject: driver === 'tui' ? ['tools', 'ui', 'dialog', 'sessions'] : ['tools'],
    async apply(ctx) {
      const files = (await Promise.all(paths.map(entries))).flat()
      const commands = new Map<string, Command>()
      const handlers = new Map<string, Handler[]>()
      const screen = driver === 'tui' ? ctx.ui : undefined
      const ui = rpc?.controls ?? (screen && terminal(screen))
      const supported = new Set([
        'session_start',
        'session_shutdown',
        'before_agent_start',
        'agent_start',
        'tool_call',
        'tool_result',
        ...(ui
          ? ['input', 'agent_settled', 'model_select', 'thinking_level_select', ...streamHooks]
          : []),
        ...(rpc ? ['session_before_switch', 'session_before_fork', 'session_info_changed'] : []),
      ])
      let sessionManager: Session | undefined
      function context(signal?: AbortSignal) {
        const mode = rpc ? 'rpc' : screen ? 'tui' : 'print'
        return { cwd: root, mode, hasUI: !!ui, ui, signal, sessionManager }
      }
      async function invoke(handler: Handler, event: object, signal?: AbortSignal) {
        const value = handler(event, context(signal))
        if (!signal || !value || typeof value !== 'object') return value
        const cancelled = Promise.withResolvers<never>()
        using _abort = addAbortListener(signal, () => cancelled.reject(signal.reason))
        return await Promise.race([value, cancelled.promise])
      }
      // Observers receive a copy. A broken status widget must not fail a committed turn.
      async function notify(event: PiEvent, signal?: AbortSignal) {
        for (const handler of handlers.get(event.type)?.slice() ?? []) {
          try {
            await invoke(handler, structuredClone(event), signal)
          } catch {
            if (!signal?.aborted) ctx.logger.warn('Pi observer failed: ' + event.type)
          }
        }
      }
      async function selection(previous: Selection, next: Selection, cycle: boolean) {
        if (next.current && previous.current !== next.current)
          await notify({
            type: 'model_select',
            model: modelInfo(next.current),
            previousModel: previous.current ? modelInfo(previous.current) : undefined,
            source: cycle ? 'cycle' : 'set',
          })
        if (previous.thinking !== next.thinking)
          await notify({
            type: 'thinking_level_select',
            level: next.thinking,
            previousLevel: previous.thinking,
          })
      }
      async function emit(type: string, fields: object, signal?: AbortSignal) {
        for (const handler of handlers.get(type)?.slice() ?? []) {
          signal?.throwIfAborted()
          const result = (await invoke(handler, { type, ...fields }, signal)) as
            Record<string, unknown> | undefined
          if (!result) continue
          if (type === 'tool_call' && result.block)
            throw Error(typeof result.reason === 'string' ? result.reason : 'Blocked by extension')
          if (type === 'input') {
            if (result.action === 'handled') return false
            if (result.action === 'transform') {
              const text = z
                .string()
                .refine((s) => !!s.trim() && s.isWellFormed())
                .parse(result.text)
              Object.assign(
                fields,
                { text },
                result.images === undefined ? {} : { images: result.images },
              )
            }
          } else if (type === 'before_agent_start' && typeof result.systemPrompt === 'string') {
            Object.assign(fields, { systemPrompt: result.systemPrompt })
          } else if (type.startsWith('session_before_') && result.cancel) return false
        }
        return true
      }
      async function input(
        text: string,
        files: readonly ImageAttachment[] | undefined,
        signal: AbortSignal,
        streamingBehavior?: 'steer' | 'followUp',
      ) {
        const value = {
          text,
          images: imageBlocks(files),
          source: rpc ? 'rpc' : 'interactive',
          streamingBehavior,
        }
        if (!(await emit('input', value, signal))) return
        signal.throwIfAborted()
        if (value.images) validateImages(value.images)
        return {
          text: value.text,
          images: value.images?.map(({ data, mimeType }) => ({ data, mimeType })),
        }
      }
      // Both interactive drivers run one prompt at a time. Reuse the redacted
      // RPC transcript, keeping async observers ordered and off the token path.
      let active: { start(): void; drain(): Promise<void>; push(event: PiEvent): void } | undefined
      const stream: NonNullable<Bridge['stream']> = (route, prompt, images, signal, send) => {
        const gate = Promise.withResolvers<void>()
        let tail = gate.promise
        let turnIndex = -1
        function push(event: PiEvent) {
          const { type } = event
          if (type === 'turn_start') turnIndex++
          if (type === 'agent_start' || !handlers.has(type)) return
          if (type === 'turn_start' || type === 'turn_end')
            event = { ...event, turnIndex, timestamp: Date.now() }
          tail = tail.then(() => notify(event, signal))
        }
        active = { start: gate.resolve, drain: () => tail, push }
        const log = events(
          ctx,
          (event) => {
            send?.(event)
            push(event)
          },
          route,
          prompt,
          images,
        )
        return {
          observeRequest: log.observeRequest,
          async done(result, aborted) {
            active = undefined
            gate.resolve()
            log.done(result, aborted)
            await tail
          },
        }
      }
      function command(prompt: string) {
        const match = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(prompt)
        const item = match && commands.get(match[1]!)
        if (item)
          return async (signal: AbortSignal) => {
            await item.handler(match[2] ?? '', context(signal))
          }
        return undefined
      }
      const { registerProvider, unregisterProvider, finish } = providerRegistry(
        driver ? models : undefined,
      )
      const api = {
        registerProvider,
        unregisterProvider,
        setLabel(id: string, label?: string) {
          if (!sessionManager) throw Error('No active Pi session')
          sessionManager.setLabel(id, label)
        },
        registerShortcut(
          key: string,
          item: { description?: string; handler(ctx: object): unknown },
        ) {
          if (!screen) return
          if (typeof item.handler !== 'function' || /^ctrl\+[aekuwyz]$/i.test(key))
            throw Error('Invalid or reserved Pi shortcut: ' + key)
          // Route through the same idle-only command path as native shortcuts.
          const name = 'pi-key-' + key.toLowerCase().replaceAll('+', '-')
          api.registerCommand(name, {
            description: item.description ?? key,
            handler: (_, context) => item.handler(context),
          })
          ctx.effect(() => screen.registerShortcut(key, '/' + name))
        },
        registerCommand(name: string, item: Command) {
          if (
            !/^[a-z][\w-]*$/.test(name) ||
            commands.has(name) ||
            typeof item.handler !== 'function'
          )
            throw Error('Invalid or duplicate Pi command: ' + name)
          commands.set(name, item)
          const dialog = ctx.get('dialog')
          if (dialog)
            ctx.effect(() =>
              dialog.add(name, item.description ?? name, async (args) => {
                await item.handler(args, context())
                return ''
              }),
            )
        },
        registerTool(tool: Definition) {
          const { name, description, parameters } = tool
          if (parameters.type !== 'object' || typeof tool.execute !== 'function')
            throw Error('Invalid Pi tool')
          const validate = z.fromJSONSchema(parameters)
          ctx.effect(() =>
            ctx.tools.add({
              name,
              description,
              parameters,
              access: 'exec',
              async execute(raw, { signal, id }) {
                const owner = active
                let closed = false
                function update(partialResult: unknown) {
                  if (closed || signal.aborted || owner !== active) return
                  rpc?.progress(id!, name, partialResult)
                  if (!owner) return
                  const mask = prompts.get(signal)?.mask ?? redactor().mask
                  owner.push({
                    type: 'tool_execution_update',
                    toolCallId: mask(id!),
                    toolName: mask(name),
                    ...maskedJson(JSON.stringify({ args: raw, partialResult }), mask),
                  })
                }
                try {
                  const result = await tool.execute(
                    id!,
                    validate.parse(raw),
                    signal,
                    update,
                    context(signal),
                  )
                  const text = textOf(result.content)
                  if (result.isError || !text) throw Error(text || 'Expected a Pi text tool result')
                  if (screen && !signal.aborted) preview(screen, tool, root, id!, raw, result)
                  return text
                } finally {
                  closed = true
                }
              },
            }),
          )
        },
        getActiveTools: () => ctx.tools.specs().map((tool) => tool.name),
        getAllTools: () => ctx.tools.specs(),
        on(type: string, handler: Handler) {
          if (!supported.has(type)) throw Error('Unsupported Pi hook: ' + type)
          if (typeof handler !== 'function') throw Error('Invalid Pi handler: ' + type)
          const list = handlers.get(type) ?? []
          list.push(handler)
          handlers.set(type, list)
          return () => {
            const i = list.indexOf(handler)
            if (i >= 0) list.splice(i, 1)
          }
        },
      }
      const sdk = process.env.AICODE_PI_DIR
      if (sdk) {
        if (!isAbsolute(sdk))
          throw Error('AICODE_PI_DIR must be an absolute trusted Pi installation')
        const loader = pathToFileURL(join(sdk, 'dist/core/extensions/loader.js'))
        const { loadExtensions } = await import(loader.href)
        const { errors, extensions, runtime } = await loadExtensions(files, root)
        if (errors.length) throw Error('Pi extension load failed: ' + errors[0].error)
        if (runtime.pendingNativeProviderRegistrations?.length)
          throw Error('Native Pi providers are unsupported')
        for (const { name, config } of runtime.pendingProviderRegistrations ?? [])
          api.registerProvider(name, config)
        runtime.registerProvider = api.registerProvider
        runtime.unregisterProvider = api.unregisterProvider
        runtime.getActiveTools = api.getActiveTools
        runtime.getAllTools = api.getAllTools
        runtime.setLabel = api.setLabel
        for (const extension of extensions) {
          for (const [key, item] of extension.shortcuts) api.registerShortcut(key, item)
          for (const { definition } of extension.tools.values()) api.registerTool(definition)
          for (const [name, cmd] of extension.commands) api.registerCommand(name, cmd)
          for (const [type, list] of extension.handlers)
            for (const handler of list) api.on(type, handler)
        }
      } else
        for (const file of files) {
          const extension = await import(pathToFileURL(file).href)
          await extension.default(api)
        }
      const registeredModels = finish()
      const prompts = new WeakMap<AbortSignal, { prompt: string; mask: (s: string) => string }>()
      ctx.on('agent/open', (signal, { prompt, mask }) => {
        prompts.set(signal, { prompt, mask })
      })
      ctx.on('agent/start', async (signal, notes) => {
        const start = { messageType: 'user', prompt: prompts.get(signal)?.prompt, systemPrompt: '' }
        await emit('before_agent_start', start, signal)
        if (start.systemPrompt) notes.push(start.systemPrompt)
        await emit('agent_start', {}, signal)
        active?.start()
        await active?.drain()
      })
      if (handlers.has('tool_call'))
        ctx.on('tool/before', async (call, signal) => {
          await active?.drain()
          await emit(
            'tool_call',
            { toolName: call.name, toolCallId: call.id, input: JSON.parse(call.arguments) },
            signal,
          )
        })
      if (handlers.has('tool_result'))
        ctx.on('tool/result', async (call, result, signal) => {
          await active?.drain()
          const event = {
            type: 'tool_result',
            toolName: call.name,
            toolCallId: call.id,
            input: toolArgs(call) ?? {},
            isError: !result.ok,
          }
          let text: string | undefined
          for (const handler of handlers.get('tool_result')!.slice()) {
            signal.throwIfAborted()
            const content = [{ type: 'text', text: text ?? result.content }]
            try {
              const patch = (await invoke(handler, { ...event, content }, signal)) as
                { content?: Content } | undefined
              if (Array.isArray(patch?.content)) text = textOf(patch.content)
            } catch {
              signal.throwIfAborted()
              ctx.logger.warn('Pi tool_result failed. Kept previous response.')
            }
          }
          if (text === undefined || result.access !== 'read') return
          return (prompts.get(signal)?.mask ?? redactor().mask)(text)
        })
      ctx.effect(() => async () => {
        await emit('session_shutdown', { reason: 'quit' })
      })
      ctx.provide('piExtensions', {
        registeredModels,
        input: handlers.has('input') ? input : undefined,
        stream: streamHooks.some((type) => handlers.has(type)) ? stream : undefined,
        notify,
        selection:
          handlers.has('model_select') || handlers.has('thinking_level_select')
            ? selection
            : undefined,
        async start(session, signal) {
          sessionManager =
            typeof session === 'function' ? branch(ctx, () => ctx.dialog.name, session) : session
          await emit('session_start', { reason: 'startup' }, signal)
        },
        commands: () =>
          Array.from(commands, ([name, { description }]) => ({
            name,
            description,
            source: 'extension',
            sourceInfo: { source: 'local', scope: 'temporary', origin: 'top-level' },
          })),
        command,
        before: emit,
      })
      if (!ui) await emit('session_start', { reason: 'startup' })
    },
  }
}
