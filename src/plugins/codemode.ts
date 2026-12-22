import { addAbortListener, once } from 'node:events'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, join, relative, sep } from 'node:path'
import { Worker } from 'node:worker_threads'
import { z } from 'zod'
import { defineTool } from '../contracts.ts'
import { register } from './tools.ts'

// The package itself runs as trusted host code. Resolve only the operator's installation.
function engine(directory: string, root: string) {
  if (!isAbsolute(directory))
    throw Error('--codemode requires an absolute QuickJS package directory')
  const dir = realpathSync.native(directory)
  const path = relative(realpathSync.native(root), dir)
  if (!isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep))
    throw Error('Install quickjs-emscripten outside the workspace')
  const entry = join(dir, 'dist', 'index.js')
  if (
    JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).name !== 'quickjs-emscripten' ||
    relative(entry, realpathSync.native(entry)) ||
    statSync(entry).nlink !== 1
  )
    throw Error('Expected a trusted quickjs-emscripten package with an unlinked entry')
  return entry
}

const packet = z.union([
  z.strictObject({ output: z.string(), failed: z.boolean() }),
  z.strictObject({
    calls: z
      .array(z.strictObject({ name: z.string().max(64), args: z.string() }))
      .min(1)
      .max(16),
  }),
])

export function codemode(directory: string, root = process.cwd()) {
  const entry = engine(directory, root)
  return register('codemode', (ctx) => {
    const shutdown = new AbortController()
    ctx.effect(() => () => shutdown.abort())
    return [
      defineTool({
        name: 'codemode',
        directOnly: true,
        description:
          'Run an async QuickJS function body. Use await tools.name(args) for up to 16 visible unprivileged reads (text results), ALL_TOOLS or await api(name) for schemas. Return a value or use text(value). No Node, network or timers. 10s total.',
        access: 'read',
        schema: z.strictObject({ code: z.string().min(1).max(16384) }),
        async run({ code }, context) {
          const reads = ctx.tools.reads(context)
          const specs = JSON.stringify(reads.specs)
          if (Buffer.byteLength(code) > 16384 || Buffer.byteLength(specs) > 262144)
            throw Error('Codemode script or tool catalog too large')
          const stop = new AbortController()
          const signal = AbortSignal.any([
            context.signal,
            shutdown.signal,
            stop.signal,
            AbortSignal.timeout(10000),
          ])
          const file = import.meta.url.endsWith('.ts')
            ? './codemode-worker.ts'
            : './codemode-worker.js'
          const worker = new Worker(new URL(file, import.meta.url), {
            workerData: { entry, code, specs },
            env: {},
            execArgv: [],
            resourceLimits: { maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 8 },
          })
          worker.once('error', (error) => stop.abort(error))
          worker.once('exit', () => stop.abort(Error('Codemode worker exited')))
          let terminating: Promise<number> | undefined
          const terminate = () => (terminating ??= worker.terminate())
          using _abort = addAbortListener(signal, terminate)
          let calls = 0
          let bytes = 256 * 1024
          try {
            for (;;) {
              const [raw] = await once(worker, 'message', { signal })
              if (typeof raw !== 'string' || (bytes -= Buffer.byteLength(raw)) < 0)
                throw Error('Codemode message limit reached')
              const message = packet.parse(JSON.parse(raw))
              if ('output' in message) {
                if (Buffer.byteLength(message.output) > 20000)
                  throw Error('Codemode output exceeds 20000 bytes')
                if (message.failed) throw Error(message.output)
                return message.output || 'Script completed'
              }
              if ((calls += message.calls.length) > 16) throw Error('Codemode call limit reached')
              if (message.calls.some(({ args }) => Buffer.byteLength(args) > 16384))
                throw Error('Codemode arguments too large')
              const answers = await reads.batch(message.calls, signal)
              const reply = JSON.stringify(answers.map(({ ok, content }) => ({ ok, content })))
              if ((bytes -= Buffer.byteLength(reply)) < 0)
                throw Error('Codemode message limit reached')
              worker.postMessage(reply)
            }
          } catch (error) {
            signal.throwIfAborted()
            throw error
          } finally {
            await terminate()
          }
        },
      }),
    ]
  })
}
