import {
  IncompleteResponse,
  type Model,
  type ModelRequest,
  type ModelResponse,
  type Usage,
} from './contracts.ts'
import { estimate } from './shared.ts'

export type ObserveRequest = (worker: boolean) => Pick<
  ModelRequest,
  'onResponse' | 'onToolInput' | 'onToolStart'
> & {
  finish(usage: Usage | undefined, outcome: 'ok' | 'empty' | 'failed'): void
}

export class TokenBudgetError extends RangeError {
  readonly budget: { used: number; limit: number; estimated: boolean }
  constructor(reason: string, meter: RunMeter) {
    super('Token budget ' + reason)
    const used = meter.usage.input + meter.usage.output
    this.budget = { used, limit: used + meter.remaining, estimated: meter.estimated }
  }
}

/** Each worker receives a separate bounded share. Settlement includes failed requests. */
export class RunMeter {
  readonly usage: Usage = { input: 0, output: 0, cached: 0 }
  estimated = false
  steps = 0
  private reserve = 0
  private readonly tokens: number
  private readonly limit: number
  private readonly observe?: ObserveRequest
  constructor(tokens: number, steps: number, observe?: ObserveRequest) {
    this.tokens = tokens
    this.limit = steps
    this.observe = observe
  }
  get remaining() {
    return this.tokens - this.usage.input - this.usage.output
  }
  get stepsLeft() {
    return this.limit - this.steps
  }
  beforeTool() {
    if (this.remaining <= 0) throw new TokenBudgetError('exhausted before tool execution', this)
  }
  private debit(usage: Usage) {
    this.usage.input += usage.input
    this.usage.output += usage.output
    this.usage.cached += usage.cached
  }
  split(count: number) {
    const steps = Math.floor((this.stepsLeft - 1) / count)
    const tokens = Math.floor((this.remaining - this.reserve) / count)
    if (steps < 1 || tokens < 1)
      throw new RangeError('Insufficient budget for delegation and final answer')
    const worker = this.observe?.bind(null, true)
    return Array.from({ length: count }, () => new RunMeter(tokens, steps, worker))
  }
  settle(children: RunMeter[]) {
    for (const child of children) {
      this.debit(child.usage)
      this.estimated ||= child.estimated
      this.steps += child.steps
    }
  }
  async complete(model: Model, request: ModelRequest, input: number) {
    if (!this.stepsLeft) throw new RangeError('Step limit reached before model request')
    const maxTokens = Math.min(request.maxTokens, this.remaining - input)
    if (maxTokens < 1) throw new TokenBudgetError('exhausted before model request', this)
    this.steps++
    const observer = this.observe?.(false)
    let response: ModelResponse
    try {
      const options = { ...request, maxTokens }
      if (observer?.onResponse) options.onResponse = observer.onResponse
      if (observer?.onToolStart && !request.finalAnswerOnly)
        options.onToolStart = observer.onToolStart
      if (observer?.onToolInput) options.onToolInput = observer.onToolInput
      response = await model.complete(options)
    } catch (error) {
      const reported = error instanceof IncompleteResponse ? error.usage : undefined
      this.estimated ||= !reported
      this.debit(reported ?? { input, output: maxTokens, cached: 0 })
      observer?.finish(reported, 'failed')
      throw error
    }
    const { usage, ...reply } = response
    const size = estimate(reply)
    this.estimated ||= !usage
    this.debit(usage ?? { input, output: size, cached: 0 })
    observer?.finish(
      usage,
      this.remaining < 0 ? 'failed' : reply.calls.length || reply.content.trim() ? 'ok' : 'empty',
    )
    // Billable usage can exceed our preflight estimate. Count it once and
    // reject the response before tools run or a final answer is committed.
    if (this.remaining < 0) throw new TokenBudgetError('exceeded by model response', this)
    // Preserve the current prefix and space for a short worker report and final reply.
    this.reserve = input + size + 512
    return reply
  }
}
