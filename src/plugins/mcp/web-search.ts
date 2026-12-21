import { z } from 'zod'
import { defineTool } from '../../contracts.ts'
import { clip } from '../../shared.ts'
import { register } from '../tools.ts'
import { callPublicTool } from './index.ts'

// The approved query is the only model-provided data sent to this endpoint.
const search = defineTool({
  name: 'web_search',
  access: 'read',
  requiresApproval: true,
  description:
    'Search the public web via Exa for current facts. Use public keywords only. Check dates and cite source URLs.',
  schema: z.strictObject({
    query: z
      .string()
      .min(1)
      .max(240)
      .regex(/^[^\p{C}\p{Zl}\p{Zp}]+$/u),
  }),
  async run({ query }, { signal }) {
    const result = await callPublicTool(
      'https://mcp.exa.ai/mcp',
      'web_search_exa',
      {
        query,
        objective:
          'Prefer recent primary sources. Return dates, URLs and evidence relevant to the query, excluding stale duplicates.',
        numResults: 5,
      },
      AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
    )
    return clip(result, 6000)
  },
})

export default register('web-search', [search])
