import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Context } from 'cordis'
import { boot } from '../src/core/index.ts'

test('boot resolves late providers, rolls back unresolved graphs and unwinds effects', async () => {
  const changes: string[] = []
  const plugin = {
    name: 'consumer',
    inject: ['example'],
    apply(ctx: Context) {
      changes.push(ctx.get('example'))
      ctx.effect(() => () => changes.push('disposed'))
    },
  }
  const provider = {
    name: 'provider',
    async apply(ctx: Context) {
      await Promise.resolve()
      ctx.provide('example', 'ready')
    },
  }
  const ctx = await boot([plugin, provider])
  assert.deepEqual(changes, ['ready'])
  await ctx.fiber.dispose()
  assert.deepEqual(changes, ['ready', 'disposed'])
  await assert.rejects(
    boot([plugin, provider, { name: 'broken', inject: ['missing'], apply() {} }]),
    /broken.*missing/,
  )
  assert.deepEqual(changes, ['ready', 'disposed', 'ready', 'disposed'])
})
