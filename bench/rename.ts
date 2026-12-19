import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempDisposable, readdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHarness, estimate, type Model } from '../src/index.ts'

const before = 'amountDue'
const after = 'payableTotal'
const origin = 'pricing.ts'
const prompt = `Rename the exported function ${before} in ${origin} to ${after} across the project. Preserve unrelated functions, aliases and object keys. Check TypeScript diagnostics.`

// Only setup and the independent postcondition see these files. Both scripts
// must discover locations and construct mutations from actual tool results.
function billing(symbol: string): Record<string, string> {
  return {
    'pricing.ts': `export interface Invoice { subtotal: number; credit: number }
export function ${symbol}(invoice: Invoice) {
  const balance = invoice.subtotal - invoice.credit
  return balance > 0 ? balance : 0
}
`,
    'receipt.ts': `import { ${symbol}, type Invoice } from './pricing'
export function receipt(invoice: Invoice, currency: string) {
  return { amountDue: ${symbol}(invoice), currency }
}
`,
    'discount.ts': `import { ${symbol}, type Invoice } from './pricing'
export function eligible(invoice: Invoice, threshold: number) {
  return ${symbol}(invoice) >= threshold
}
`,
    'preview.ts': `import * as pricing from './pricing'
export function preview(invoice: pricing.Invoice) {
  const total = pricing.${symbol}(invoice)
  return total > 0 ? 'Balance: ' + total : 'Paid'
}
`,
    'settlement.ts': `import { ${symbol} as balance, type Invoice } from './pricing'
export function settle(invoice: Invoice, paid: number) {
  return paid >= balance(invoice)
}
`,
    'legacy.ts': `export function amountDue(units: number, price: number) {
  return units * price
}
`,
  }
}

type Operation = { name: string; args: Record<string, unknown> }
type Plan = Generator<Operation[], void, string[]>
function* manual(): Plan {
  const [hits] = yield [{ name: 'search', args: { query: before } }]
  const paths = [...new Set(hits!.split('\n').map((line) => line.split(':')[0]!))].sort()
  const sources = yield paths.map((path) => ({ name: 'read', args: { path } }))
  const calls: Operation[] = []
  for (const [index, path] of paths.entries()) {
    const source = sources[index]!
    if (path !== origin && !source.includes("from './pricing'")) continue
    // Choose short exact anchors from the read instead of sending entire files.
    const edits = Array.from(source.matchAll(/\bamountDue(?: as |,|\()/g), ([old]) => ({
      old,
      new: old.replace(before, after),
    }))
    assert(edits.length)
    calls.push({ name: 'edit', args: edits.length === 1 ? { path, ...edits[0] } : { path, edits } })
  }
  yield calls
}

function* semantic(): Plan {
  const [symbols] = yield [{ name: 'code', args: { op: 'symbols', path: origin, query: before } }]
  const target = /^(.*?):(\d+):(\d+) function amountDue$/m.exec(symbols!)
  assert(target, symbols)
  const args = { path: target[1], line: Number(target[2]), column: Number(target[3]), query: after }
  const [preview] = yield [{ name: 'code', args: { op: 'rename', ...args } }]
  const version = /^version ([\da-f]{16})/m.exec(preview!)?.[1]
  assert(version, preview)
  yield [{ name: 'rename', args: { ...args, version } }]
}

function* verified(plan: Plan): Plan {
  yield* plan
  const [diagnostics] = yield [{ name: 'code', args: { op: 'diagnostics' } }]
  assert.equal(diagnostics, '(none)')
}

async function trial(plan: Plan) {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'aicode-bench-'))
  const root = dir.path
  for (const [path, text] of Object.entries(billing(before)))
    await writeFile(join(root, path), text)
  const operations: Record<string, number> = {}
  const counts = {
    requests: 0,
    inputTokens: 0,
    outputTokens: 0,
    toolCalls: 0,
    toolErrors: 0,
    toolResultBytes: 0,
    operations,
  }
  const script = verified(plan)
  let pending: string[] = []
  const model: Model = {
    async complete({ messages, tools }) {
      counts.requests++
      counts.inputTokens += estimate({ messages, tools })
      const results = pending.map((id, i) => {
        const result = messages[messages.length - pending.length + i]
        assert(result?.role === 'tool' && result.id === id, 'Tool response missing from request')
        counts.toolResultBytes += Buffer.byteLength(result.content)
        return result.content
      })
      const batch = script.next(results)
      const calls = batch.done
        ? []
        : batch.value.map(({ name, args }) => {
            const op = name === 'code' ? 'code.' + args.op : name
            operations[op] = (operations[op] ?? 0) + 1
            return { name, id: String(++counts.toolCalls), arguments: JSON.stringify(args) }
          })
      pending = calls.map((call) => call.id)
      const reply = { content: batch.done ? 'Renamed and checked.' : '', calls }
      counts.outputTokens += estimate(reply)
      return reply
    },
  }
  const ctx = await createHarness({
    root,
    model,
    learn: false,
    write: true,
    checkCode: true,
    steps: 8,
  })
  ctx.on('agent/event', (event) => {
    if (event.type === 'results') counts.toolErrors += event.ok.filter((ok) => !ok).length
  })
  try {
    const start = performance.now()
    const result = await ctx.agent.run(prompt)
    const ms = performance.now() - start
    assert.equal(counts.requests, result.steps)
    assert.equal(counts.outputTokens, result.usage.output)
    assert.equal(counts.toolErrors, 0)
    const expected = billing(after)
    assert.deepEqual((await readdir(root)).sort(), Object.keys(expected).sort())
    for (const [path, text] of Object.entries(expected))
      assert.equal(await readFile(join(root, path), 'utf8'), text, path)
    return { counts, ms }
  } finally {
    await ctx.fiber.dispose()
  }
}

type Trial = Awaited<ReturnType<typeof trial>>

function summarize(runs: Trial[]) {
  const { counts } = runs[0]!
  for (const run of runs) assert.deepEqual(run.counts, counts, 'Non-repeatable workload')
  const times = runs.map((r) => r.ms).sort((a, b) => a - b)
  const middle = times.length / 2
  const medianMs = Number(((times[middle - 1]! + times[middle]!) / 2).toFixed(2))
  return { ...counts, medianMs }
}

export async function benchmarkRename(samples = 4) {
  assert(
    Number.isSafeInteger(samples) && samples >= 2 && samples % 2 === 0,
    'Use an even number of paired samples',
  )
  const plans = { manual, semantic }
  const runs: Record<keyof typeof plans, Trial[]> = { manual: [], semantic: [] }
  for (let i = 0; i <= samples; i++) {
    const order = ['manual', 'semantic'] as const
    for (const name of i % 2 ? order : order.toReversed()) {
      const result = await trial(plans[name]())
      if (i) runs[name].push(result)
    }
  }
  const source = billing(before)
  const expected = billing(after)
  return {
    metric:
      'Offline scripted TS rename, median agent.run ms, alternating order after one warmup each',
    tokenEstimate: 'ceil(UTF-8 JSON bytes / 3) per {messages,tools} and reply',
    samples,
    files: Object.keys(source).length,
    changedFiles: Object.keys(source).filter((file) => source[file] !== expected[file]).length,
    resultSHA256: createHash('sha256').update(JSON.stringify(expected)).digest('hex'),
    manual: summarize(runs.manual),
    semantic: summarize(runs.semantic),
  }
}
