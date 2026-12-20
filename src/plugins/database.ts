import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import type { Plugin } from '../core/index.ts'

declare module 'cordis' {
  interface Context {
    db: DatabaseSync
  }
}

export function database(path = ':memory:'): Plugin {
  return {
    name: 'database',
    apply(ctx) {
      if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
      const db = new DatabaseSync(path)
      ctx.effect(() => () => db.close())
      db.exec('PRAGMA busy_timeout=1500; PRAGMA journal_mode=WAL; PRAGMA trusted_schema=OFF')
      ctx.provide('db', db)
    },
  }
}
