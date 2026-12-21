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
  signal: AbortSignal
  meter?: RunMeter
}

export interface Tool extends ToolSpec {
  access: 'read' | 'write' | 'exec'
  /** Hide this tool without an approval handler. Ask before each call, even for reads. */
  requiresApproval?: boolean
  execute(raw: unknown, context: ToolContext): Promise<string>
}

export function toolParameters(schema: z.ZodObject) {
  const { $schema, ...parameters } = z.toJSONSchema(schema, { io: 'input' })
  return parameters
}

// The model schema and runtime validator always come from the same definition.
export function defineTool<S extends z.ZodObject>(
  input: Pick<Tool, 'name' | 'description' | 'access' | 'requiresApproval'> & {
    schema: S
    run(args: z.output<S>, context: ToolContext): Promise<string> | string
  },
): Tool {
  const { schema, run, ...spec } = input
  return {
    ...spec,
    parameters: toolParameters(schema),
    async execute(raw, context) {
      context.signal.throwIfAborted()
      const parsed = schema.safeParse(raw)
      if (!parsed.success) throw new Error(z.prettifyError(parsed.error))
      return run(parsed.data, context)
    },
  }
}

export interface Usage {
  input: number
  output: number
  cached: number
}

export class IncompleteResponse extends Error {
  readonly reason: string
  readonly usage?: Usage
  constructor(reason: string, usage?: Usage) {
    super(`Incomplete model response (${reason})`)
    this.reason = reason
    this.usage = usage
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

export interface ModelRequest {
  messages: readonly Message[]
  tools: readonly ToolSpec[]
  /** Tools on the last step describe prior calls only. Return an answer without new calls. */
  finalAnswerOnly?: boolean
  signal: AbortSignal
  onText(chunk: string): void
  maxTokens: number
}

export interface ModelResponse extends Reply {
  usage?: Usage
}

export interface Model {
  complete(request: ModelRequest): Promise<ModelResponse>
}
