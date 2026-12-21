import { z } from 'zod'

// Keep safe-integer validation local. The JS integer ceiling isn't a file limit.
const line = z.int().min(1).meta({ maximum: undefined })
export const path = z.string().min(1).max(2048)
export const limit = z.int().min(1).max(300).optional()
export const filePosition = z.strictObject({ path, line, column: line })
export const readRange = z.strictObject({ path, start: line.default(1), limit: limit.default(120) })
