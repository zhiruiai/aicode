import { z } from 'zod'
import type { RunMeter } from './meter.ts'

export interface ToolCall {
  id: string
  name: string
  arguments: string
}

export interface ToolSpec {
  name: string
  description: string
  parameters: Record<string, unknown>
}

export interface ToolContext {
  id?: string
  signal: AbortSignal
  meter?: RunMeter
}

export interface Tool extends ToolSpec {
  access: 'read' | 'write' | 'exec'
  /** Hide this tool without an approval handler. Ask before each call, even for reads. */
  requiresApproval?: boolean
  /** Needs the original turn signal or its own model run. Excluded from nested reads. */
  directOnly?: boolean
  execute(raw: unknown, context: ToolContext): Promise<string>
}

export function toolParameters(schema: z.ZodObject) {
  const { $schema, ...parameters } = z.toJSONSchema(schema, { io: 'input' })
  return parameters
}

// Validate once, before approval and mutation tracking. A wrapper replacing
// execute must always run its own code, even if it copied the tool metadata.
type Prepared = (context: ToolContext) => Promise<string> | string
const prepare = new WeakMap<Tool['execute'], (raw: unknown) => Prepared>()

export function prepareTool(tool: Tool, raw: unknown): Prepared {
  const { execute } = tool
  return prepare.get(execute)?.(raw) ?? ((context) => execute.call(tool, raw, context))
}

/** Keep schema checks pure. They run before approval. Put side effects in run. */
export function defineTool<S extends z.ZodObject>(
  input: Pick<Tool, 'name' | 'description' | 'access' | 'requiresApproval' | 'directOnly'> & {
    schema: S
    run(args: z.output<S>, context: ToolContext): Promise<string> | string
  },
): Tool {
  const { schema, run, ...spec } = input
  function parse(raw: unknown): Prepared {
    const parsed = schema.safeParse(raw)
    if (!parsed.success) throw new Error(z.prettifyError(parsed.error))
    return (context) => {
      context.signal.throwIfAborted()
      return run(parsed.data, context)
    }
  }
  const execute: Tool['execute'] = async (raw, context) => {
    context.signal.throwIfAborted()
    return parse(raw)(context)
  }
  prepare.set(execute, parse)
  return { ...spec, parameters: toolParameters(schema), execute }
}

export interface Usage {
  input: number
  output: number
  cached: number
}

export class IncompleteResponse extends Error {
  readonly reason: string
  readonly usage?: Usage
  readonly endedInTool: boolean
  constructor(reason: string, usage?: Usage, endedInTool = false) {
    super(
      reason === 'interrupted'
        ? 'Interrupted model stream'
        : `Incomplete model response (${reason})`,
    )
    this.reason = reason
    this.usage = usage
    this.endedInTool = endedInTool
  }
}

export interface Reply {
  content: string
  calls: ToolCall[]
  reasoning?: string
}

export interface ImageAttachment {
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp'
  /** Base64 image content, without a data URL prefix. */
  data: string
}
export interface AudioAttachment {
  mimeType: 'audio/wav' | 'audio/mpeg' | 'audio/mp3'
  data: string
}
export type Message =
  | {
      role: 'user' | 'system'
      content: string
      images?: readonly ImageAttachment[]
      audio?: AudioAttachment
    }
  | ({ role: 'assistant' } & Reply)
  | { role: 'tool'; id: string; content: string }

/** Per-request control for transient transport failures before the response starts. */
export interface ModelRetry {
  enabled?: boolean
  /** The abort callback cancels only this wait, never a subsequent request. */
  onStart?(
    info: { attempt: number; maxAttempts: number; delayMs: number; errorMessage: string },
    abort: () => void,
  ): void
  onEnd?(info: { attempt: number; success: boolean; finalError?: string }): void
}

export interface ModelRequest {
  messages: readonly Message[]
  tools: readonly ToolSpec[]
  /** Tools on the last step describe prior calls only. Return an answer without new calls. */
  finalAnswerOnly?: boolean
  retry?: ModelRetry
  /** Shared run budget. Charge a retry only after its cancellable wait. */
  retryBudget?: { remaining: number; dispatch(reason: string): void }
  signal: AbortSignal
  /** Successful HTTP response headers arrived. No body or headers are exposed. */
  onResponse?(): void
  onText(chunk: string): void
  /** Provisional stream metadata only. Never authorize or execute from this event. */
  onToolStart?(call: Pick<ToolCall, 'id' | 'name'> & { index: number }): void
  /** UTF-8 bytes of streamed tool arguments, never the partial JSON. */
  onToolInput?(bytes: number): void
  maxTokens: number
}

export interface ModelResponse extends Reply {
  usage?: Usage
}

export interface Model {
  complete(request: ModelRequest): Promise<ModelResponse>
}
