import { Context } from 'cordis'

export interface Plugin {
  name: string
  inject?: readonly string[]
  apply(ctx: Context): void | Promise<void>
}

export function provide<K extends keyof Context & string>(name: K, value: Context[K]): Plugin {
  return {
    name,
    apply(ctx) {
      ctx.provide(name, value)
    },
  }
}

/** Start one isolated graph, including asynchronous dependencies, or roll the whole graph back. */
export async function boot(plugins: readonly Plugin[]): Promise<Context> {
  const root = new Context()
  try {
    const fibers = plugins.map((plugin) => root.use(plugin))
    // A pending fiber can start loading after an asynchronous provider settles.
    do {
      await Promise.all(fibers)
    } while (fibers.some((fiber) => fiber.inertia))
    const pending = fibers.filter((fiber) => !fiber.isReady)
    if (pending.length) {
      throw new Error(
        pending
          .map((fiber) => {
            const missing = Object.keys(fiber.inject).filter((key) => !root.get(key))
            return `${fiber.name} needs ${missing.join(', ')}`
          })
          .join('\n'),
      )
    }
    return root
  } catch (error) {
    await root.fiber.dispose()
    throw error
  }
}
