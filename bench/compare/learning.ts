import { modelFromEnv } from '../../src/index.ts'
import { benchmarkLearning } from '../learning.ts'
import { broker, type Target } from './broker.ts'

/** Only the two held-out runs can reach the provider. Each has its own HTTP cap. */
export async function pairedLearning(target: Target, onFirst: boolean, send?: typeof fetch) {
  type Stats = Awaited<ReturnType<typeof broker>>['stats']
  const usage = new Map<boolean, Stats>()
  const trial = await benchmarkLearning(async (learn, invoke) => {
    await using service = await broker(target, AbortSignal.timeout(240000), send)
    await invoke(
      modelFromEnv({
        AICODE_PROVIDER: 'custom',
        AICODE_API_KEY: service.token,
        AICODE_BASE_URL: service.url,
        AICODE_MODEL: target.model,
      }),
    )
    if (!service.stats.requests) throw Error('No requests during learning comparison')
    usage.set(learn, service.stats)
  }, onFirst)
  const pair = trial.pairs.find((row) => row.phase === 'holdout')!
  return Array.from(usage, ([learn, stats]) => {
    const run = learn ? pair.on : pair.off
    return {
      learn,
      ...stats,
      ...run,
      passed: run.passed && stats.answered && !stats.denied,
    }
  })
}
