import { z } from 'zod'
import type { StatementSync } from 'node:sqlite'
import type { Usage } from '../../contracts.ts'

export interface SessionUsage extends Usage {
  turns: number
  estimated: boolean
  pricedTurns: number
  costUSD?: number
}

const rate = z.number().nonnegative().max(1e9)
const prices = z.strictObject({ input: rate, output: rate, cached: rate.optional() })

function configured() {
  const raw = process.env.AICODE_PRICES
  if (!raw || raw.length > 65536) return
  try {
    const parsed: unknown = JSON.parse(raw)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
      return parsed as Record<string, unknown>
  } catch {
    // Missing or malformed rates must not make history unreadable.
  }
  return undefined
}

// Provider input already includes cache reads. Apply today's explicitly supplied
// USD rates per million to the model recorded on each turn, never the active one.
export function summarize(rows: ReturnType<StatementSync['all']>): SessionUsage {
  const table = configured()
  const total: SessionUsage = {
    turns: 0,
    input: 0,
    output: 0,
    cached: 0,
    estimated: false,
    pricedTurns: 0,
  }
  let cost = 0
  for (const row of rows) {
    const turns = Number(row.turns),
      input = Number(row.input),
      output = Number(row.output),
      cached = Number(row.cached)
    total.turns += turns
    total.input += input
    total.output += output
    total.cached += cached
    total.estimated ||= !!row.estimated
    if (
      !table ||
      typeof row.model !== 'string' ||
      !Object.hasOwn(table, row.model) ||
      cached > input
    )
      continue
    const price = prices.safeParse(table[row.model])
    if (!price.success || (cached && price.data.cached === undefined)) continue
    cost +=
      (input - cached) * price.data.input +
      cached * (price.data.cached ?? 0) +
      output * price.data.output
    total.pricedTurns += turns
  }
  if (total.pricedTurns) total.costUSD = cost / 1_000_000
  return total
}
