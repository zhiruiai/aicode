import { z } from 'zod'

// Keep safe-integer validation local. The JS integer ceiling isn't a file limit.
const line = z.int().min(1).meta({ maximum: undefined })
// Input guards, not filesystem limits. Enforce locally on every path.
export const path = z.string().min(1).max(2048).meta({ minLength: undefined, maxLength: undefined })
export const limit = z.int().min(1).max(300).optional()
export const listing = z.strictObject({
  path: path.optional(),
  glob: z.string().min(1).max(128).optional(),
  limit,
})
export const search = listing.extend({
  query: z.string().min(1).max(512),
  ignoreCase: z.boolean().optional(),
  context: z.int().min(0).max(3).optional(),
})
export type Scan = Partial<z.infer<typeof search>>
export const filePosition = z.strictObject({ path, line, column: line })
export const readRange = z.strictObject({ path, start: line.default(1), limit: limit.default(120) })
export const probeSource = z
  .string()
  .max(4096)
  .refine((s) => !!s.trim() && s.isWellFormed())
