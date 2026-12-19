import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runCase, limitedFetch } from '../bench/eval/runner.ts'
import { original, projects } from '../bench/eval/cases.ts'

test('evaluation caps every network attempt including transport retries', async () => {
  let calls = 0
  const transport = limitedFetch(2, async () => {
    calls++
    return new Response('ok')
  })
  await transport.fetch('https://example.invalid')
  await transport.fetch('https://example.invalid')
  await assert.rejects(transport.fetch('https://example.invalid'), /request limit/i)
  assert.equal(calls, 2)
  assert.equal(transport.count, 2)
})

test('the cross-file fixture hides its assertions, rejects extra files, and grades real edits', async () => {
  const task = original[1]!
  const attempts: string[] = []
  const result = await runCase(task, {
    async complete({ messages }) {
      const last = messages.at(-1)!.content
      assert.doesNotMatch(JSON.stringify(messages), /held-out|type Expected =/)
      const call = (name: string, args: object) => ({
        name,
        id: 'i' + attempts.push(name),
        arguments: JSON.stringify(args),
      })
      switch (attempts.length) {
        case 0:
          return {
            content: '',
            calls: [call('write', { path: 'ignored.ts', content: 'unwanted' })],
          }
        case 1:
          assert.match(last, /denied/)
          return {
            content: '',
            calls: [
              call('edit', {
                path: 'protocol.ts',
                old: '{ route: keyof Routes; payload?: unknown }',
                new: 'never',
              }),
            ],
          }
        case 2:
          return {
            content: '',
            calls: [
              call('edit', {
                path: 'protocol.ts',
                old: 'Request = never',
                new: 'Request<M=Routes> = {[K in keyof M]: [M[K]] extends [void] ? [void] extends [M[K]] ? {route: K} : {route: K, payload:M[K]} : {route: K, payload:M[K]}}[keyof M]',
              }),
              call('edit', {
                path: 'index.ts',
                old: task.files['index.ts'],
                new: task.files['index.ts'] + "export type { Request } from './protocol'\n",
              }),
            ],
          }
        default:
          return { content: 'done', calls: [] }
      }
    },
  })
  assert.equal(result.passed, true, JSON.stringify(result))
  assert.deepEqual(result.changes, ['index.ts', 'protocol.ts'])
  const empty = await runCase(task, {
    async complete() {
      return { content: 'I finished', calls: [] }
    },
  })
  assert.equal(empty.passed, false)
  assert.equal(empty.status, 'assertions')
})

test('the public project examples cannot be edited and correct implementations also pass the independent grader', async () => {
  const solutions: Record<string, Record<string, string>> = {
    'event-map': {
      'bus.ts':
        "import type { EventMap } from './domain'\nexport interface EventBus<E=EventMap> { on<K extends keyof E>(key:K,fn:(v:E[K])=>void):()=>void;emit<K extends keyof E>(key:K,v:E[K]):void }\n",
      'index.ts':
        "export type { EventMap } from './domain'\nexport type { EventBus } from './bus'\n",
    },
    'paginated-api': {
      'page.ts':
        'export type Page<T> = { readonly items:readonly T[]; readonly next:string|null }\n',
      'client.ts':
        "import type { Page } from './page'\nexport interface Client<T> {load(cursor?:string):Promise<Page<T>>}\n",
      'index.ts': "export type { Page } from './page'\nexport type { Client } from './client'\n",
    },
  }
  for (const task of projects) {
    const empty = await runCase(
      task,
      {
        async complete() {
          return { content: 'done', calls: [] }
        },
      },
      true,
    )
    assert.equal(empty.status, 'agent')
    assert.ok(empty.diagnostic)
    let step = 0
    const result = await runCase(
      task,
      {
        async complete({ messages }) {
          assert.doesNotMatch(JSON.stringify(messages), /held-out|Check<Equal</)
          assert.match(JSON.stringify(messages), /acceptance\.ts/)
          if (!step++)
            return {
              content: '',
              calls: [
                {
                  name: 'edit',
                  id: 'bad',
                  arguments: JSON.stringify({ path: 'acceptance.ts', old: task.examples, new: '' }),
                },
                ...Object.entries(solutions[task.name]!).map(([path, text], i) => ({
                  name: 'edit',
                  id: 'e' + i,
                  arguments: JSON.stringify({ path, old: task.files[path], new: text }),
                })),
              ],
            }
          return { content: 'done', calls: [] }
        },
      },
      true,
    )
    assert.equal(result.passed, true, JSON.stringify(result))
    assert.match(result.actions[0]!, /^edit!/)
  }
})

test('evaluation counts failed model examples and automatic rechecks separately from tool errors', async () => {
  let n = 0
  const task = original[0]!
  const result = await runCase(task, {
    async complete() {
      const call = (name: string, args: object) => ({
        content: '',
        calls: [{ name, id: 'a', arguments: JSON.stringify(args) }],
      })
      switch (++n) {
        case 1:
          return call('code', {
            op: 'probe',
            source:
              "import type { IndexOf } from './tuple'\ntype Test=AICodeExpect<AICodeEqual<IndexOf<[1,2],2>,1>>",
          })
        case 2:
          return call('edit', {
            path: 'tuple.ts',
            old: task.files['tuple.ts'],
            new: 'export type IndexOf<T, N> = 1',
          })
        default:
          return { content: 'done', calls: [] }
      }
    },
  })
  assert.deepEqual(result.probes, { requested: 1, rechecked: 1, failed: 1, cached: 0 })
  assert.equal(result.toolErrors, 0)
  assert.equal(result.status, 'assertions')
})
