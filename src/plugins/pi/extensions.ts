import { readFile, realpath, stat } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { z } from 'zod'
import type { Plugin } from '../../core/index.ts'
import type { TerminalUI } from '../tui/ui.ts'
import type { PiUI } from './ui.ts'

type Handler = (event: object, context: object) => unknown
type Command = { description?: string; handler: (args: string, context: object) => unknown }
type Definition = {
  name: string
  description: string
  parameters: Record<string, unknown>
  execute: (
    id: string,
    args: unknown,
    signal: AbortSignal,
    update: (result: unknown) => void,
    context: object,
  ) => Promise<{ content: { type: string; text?: string }[]; isError?: boolean }>
}
type Session = { getSessionId(): string; getEntries(): unknown }
interface Bridge {
  start(session: Session): Promise<void>
  commands(): object[]
  command(prompt: string): ((signal: AbortSignal) => Promise<void>) | undefined
  before(type: string, fields: object, signal: AbortSignal): Promise<boolean>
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

function terminal(ui: TerminalUI) {
  return {
    async select(title: string, options: string[]) {
      const index = await ui.select(title, options)
      return index === undefined ? undefined : options[index]
    },
    confirm: async (title: string, message: string) =>
      (await ui.select(title + '\n' + message, ['Yes', 'No'])) === 0,
    input: (title: string) => ui.input(title),
    editor: (title: string, initial?: string) => ui.input(title, { initial }),
    notify: ui.notify,
    setEditorText: ui.setDraft,
    setStatus: ui.setStatus,
    setWidget: ui.setWidget,
  }
}

/** Explicit trusted imports only. Pi factory functions run with Node privileges just like Cordis plugins. */
export function piExtensions(root: string, paths: readonly string[], rpc?: PiUI): Plugin {
  return {
    name: 'pi-extensions',
    inject: ['tools'],
    async apply(ctx) {
      const commands = new Map<string, Command>()
      const handlers = new Map<string, Handler[]>()
      const screen = ctx.get('ui')
      const ui = rpc?.controls ?? (screen && terminal(screen))
      let sessionManager: Session | undefined
      function context(signal?: AbortSignal) {
        return { cwd: root, hasUI: !!ui, ui, signal, sessionManager }
      }
      async function emit(type: string, fields: object, signal?: AbortSignal) {
        for (const handler of handlers.get(type) ?? []) {
          signal?.throwIfAborted()
          const result = (await handler({ type, ...fields }, context(signal))) as
            | { block?: boolean; reason?: string; cancel?: boolean; systemPrompt?: string }
            | undefined
          if (result?.block) throw Error(result.reason || 'Blocked by extension')
          if (result?.cancel || result?.systemPrompt) return result
        }
        return undefined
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
      const api = {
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
                const result = await tool.execute(
                  id!,
                  validate.parse(raw),
                  signal,
                  (partial) => rpc?.progress(id!, name, partial),
                  context(signal),
                )
                const text = result.content
                  .filter((item) => item.type === 'text')
                  .map((item) => item.text)
                  .join('\n')
                if (result.isError || !text) throw Error(text || 'Expected a Pi text tool result')
                return text
              },
            }),
          )
        },
        getActiveTools: () => ctx.tools.specs().map((tool) => tool.name),
        getAllTools: () => ctx.tools.specs(),
        on(type: string, handler: Handler) {
          if (
            ![
              'session_start',
              'session_shutdown',
              'before_agent_start',
              'agent_start',
              'tool_call',
              ...(rpc ? ['session_before_switch', 'session_before_fork'] : []),
            ].includes(type)
          )
            throw Error('Unsupported Pi hook: ' + type)
          const list = handlers.get(type) ?? []
          list.push(handler)
          handlers.set(type, list)
        },
      }
      const files = (await Promise.all(paths.map(entries))).flat()
      const sdk = process.env.AICODE_PI_DIR
      if (sdk) {
        if (!isAbsolute(sdk))
          throw Error('AICODE_PI_DIR must be an absolute trusted Pi installation')
        const loader = pathToFileURL(join(sdk, 'dist/core/extensions/loader.js'))
        const { loadExtensions } = await import(loader.href)
        const { errors, extensions, runtime } = await loadExtensions(files, root)
        if (errors.length) throw Error('Pi extension load failed: ' + errors[0].error)
        runtime.getActiveTools = api.getActiveTools
        runtime.getAllTools = api.getAllTools
        for (const extension of extensions) {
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
      const prompts = new WeakMap<AbortSignal, string>()
      ctx.on('agent/open', (signal, request) => {
        prompts.set(signal, request.prompt)
      })
      ctx.on('agent/start', async (signal, notes) => {
        const result = await emit(
          'before_agent_start',
          { prompt: prompts.get(signal), systemPrompt: '' },
          signal,
        )
        if (result?.systemPrompt) notes.push(result.systemPrompt)
        await emit('agent_start', {}, signal)
      })
      if (handlers.has('tool_call'))
        ctx.on('tool/before', async (call, signal) => {
          await emit(
            'tool_call',
            { toolName: call.name, toolCallId: call.id, input: JSON.parse(call.arguments) },
            signal,
          )
        })
      ctx.effect(() => async () => {
        await emit('session_shutdown', { reason: 'quit' })
      })
      ctx.provide('piExtensions', {
        async start(session) {
          sessionManager = session
          await emit('session_start', { reason: 'startup' })
        },
        commands: () =>
          Array.from(commands, ([name, { description }]) => ({
            name,
            description,
            source: 'extension',
            sourceInfo: { source: 'local', scope: 'temporary', origin: 'top-level' },
          })),
        command,
        async before(type, fields, signal) {
          return !(await emit(type, fields, signal))?.cancel
        },
      })
      if (!rpc) await emit('session_start', { reason: 'startup' })
    },
  }
}
