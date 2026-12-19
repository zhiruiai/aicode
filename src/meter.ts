import {
  IncompleteResponse,
  type Model,
  type ModelRequest,
  type ModelResponse,
  type Usage,
} from './contracts.ts'
import { estimate } from './shared.ts'

/** Each worker receives a separate bounded share. Settlement includes failed requests. */
export class RunMeter {
  readonly usage: Usage = { input: 0, output: 0, cached: 0 }
  estimated = false
  steps = 0
  private reserve = 0
  private readonly tokens: number
  private readonly limit: number
  constructor(tokens: number, steps: number) {
    this.tokens = tokens
    this.limit = steps
  }
  get remaining() {
    return this.tokens - this.usage.input - this.usage.output
  }
  get stepsLeft() {
    return this.limit - this.steps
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
    return Array.from({ length: count }, () => new RunMeter(tokens, steps))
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
    if (maxTokens < 1) throw new RangeError('Token budget exhausted before model request')
    this.steps++
    let response: ModelResponse
    try {
      response = await model.complete({ ...request, maxTokens })
    } catch (error) {
      const reported = error instanceof IncompleteResponse ? error.usage : undefined
      this.estimated ||= !reported
      this.debit(reported ?? { input, output: maxTokens, cached: 0 })
      throw error
    }
    const { usage, ...reply } = response
    const size = estimate(reply)
    this.estimated ||= !usage
    this.debit(usage ?? { input, output: size, cached: 0 })
    // Billable usage can exceed our preflight estimate. Count it once and
    // reject the response before tools run or a final answer is committed.
    if (this.remaining < 0) throw new RangeError('Token budget exceeded by model response')
    // Preserve the current prefix and space for a short worker report and final reply.
    this.reserve = input + size + 512
    return reply
  }
}
