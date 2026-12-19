import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtempDisposable, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { createHarness, type HarnessOptions } from '../src/preset.ts'
import { errorText } from '../src/shared.ts'

const session = 'delivery'
const steps = ['Inspect', 'Build', 'Publish']
const prompt = 'Inspect, Build, Publish. Repair any regressions.'
const call = (name: string, args: object) => ({ id: name, name, arguments: JSON.stringify(args) })
const plan = (done: number, options: object = {}) => call('plan', { done, ...options })
const start = plan(1, { steps, verify: [2, 3] })
const build = call('write', { path: 'price.mjs', content: 'export const price = 10' })
const publish = call('write', { path: 'api.mjs', content: "export { price } from './price.mjs'" })
const done = { content: 'finished', calls: [] }
const temporary = () => mkdtempDisposable(join(tmpdir(), 'aicode-accept-'))
function settings(root: string) {
  return {
    root,
    databasePath: join(root, 'session.db'),
    tasks: true,
    learn: false,
    write: true,
    verify: [process.execPath, 'verify.mjs'],
  }
}
async function open(root: string, options: HarnessOptions) {
  const app = await createHarness({ ...settings(root), ...options })
  return { app, [Symbol.asyncDispose]: app.fiber.dispose }
}
async function verifier(root: string) {
  await writeFile(
    join(root, 'verify.mjs'),
    [
      "import { existsSync } from 'node:fs'",
      "const {price} = await import(existsSync('api.mjs') ? './api.mjs' : './price.mjs')",
      "if (price !== 10) throw Error('private price mismatch')",
    ].join('\n'),
  )
}

test('a regression after worker exit reopens the accepted stage until the revised plan passes again', async () => {
  await using dir = await temporary()
  const root = dir.path
  await verifier(root)
  const calls = [start, build, plan(2), publish, plan(3), call('checkpoint', { note: 'sentinel' })]
  const worker = [
    'import { createHarness } from ' +
      JSON.stringify(new URL('../src/preset.ts', import.meta.url).href),
    'const calls = ' + JSON.stringify(calls),
    'const app=await createHarness({...' +
      JSON.stringify(settings(root)) +
      ',model:{async complete(){',
    'if (!calls.length) process.exit(0);return {content:"",calls:[calls.shift()]}}}})',
    'app.on("tool/end",(_,result)=>{if(!result.ok)throw Error(result.content)})',
    'await app.agent.run(' + JSON.stringify(prompt) + ',{session:' + JSON.stringify(session) + '})',
  ].join('\n')
  await promisify(execFile)(process.execPath, ['--input-type=module', '-e', worker], {
    windowsHide: true,
    timeout: 60_000,
  })
  const file = join(root, 'api.mjs')
  await writeFile(file, 'export const price = 11\nexport const currency = "AUD"')
  {
    let turn = 0
    const revised = ['Inspect', 'Build', 'Repair']
    const script = [
      start,
      plan(2, { steps: revised, verify: [2] }),
      plan(2, { steps: revised }),
      plan(3),
      call('checkpoint', { note: 'private repair plan' }),
    ]
    const results: boolean[] = []
    await using retry = await open(root, {
      model: {
        async complete({ messages }) {
          if (!turn) {
            assert.match(messages[1]!.content, /Verification failed/)
            assert.match(messages[1]!.content, /Plan 2\/3 done.*Publish/)
          }
          if (!script[turn]) throw Error('second interruption')
          return { content: '', calls: [script[turn++]!] }
        },
      },
    })
    const { app } = retry
    app.on('tool/end', ({ name }, result) => {
      if (name === 'plan') results.push(result.ok)
    })
    const draft = app.tasks.draft(session)!
    assert.match(draft, /检查点 3\/3/)
    await assert.rejects(app.agent.run(draft, { session }), /second interruption/)
    assert.deepEqual(results, [false, false, true, false])
    assert.deepEqual(app.sessions.history(session), [])
    assert.match(app.tasks.draft(session)!, /检查点 2\/3/)
  }
  {
    await using noCheck = await open(root, {
      verify: undefined,
      model: {
        async complete() {
          return done
        },
      },
    })
    const { app } = noCheck
    await assert.rejects(app.agent.run(app.tasks.draft(session)!, { session }), (e: unknown) =>
      /--verify/.test(errorText(e)),
    )
  }
  const approvals: string[] = []
  let turn = 0
  await using fixed = await open(root, {
    async approveFile({ path }) {
      approvals.push(path)
      return path === 'api.mjs'
    },
    model: {
      async complete({ messages }) {
        const last = messages.at(-1)!.content
        switch (++turn) {
          case 1:
            assert.match(last, /Plan 2\/3 done.*Repair/)
            assert.match(last, /Verification failed/)
            return {
              content: '',
              calls: [call('edit', { path: 'api.mjs', old: 'price = 11', new: 'price = 10' })],
            }
          case 2:
            assert.match(last, /Verification passed/)
            return { content: '', calls: [plan(3)] }
          default:
            return done
        }
      },
    },
  })
  const { app } = fixed
  const draft = app.tasks.draft(session)!
  assert.doesNotMatch(draft, /private|sentinel|3\/3/)
  await app.agent.run(draft, { session })
  assert.deepEqual(approvals, ['api.mjs'])
  assert.equal(
    await readFile(file, 'utf8'),
    'export const price = 10\nexport const currency = "AUD"',
  )
  assert.equal(app.tasks.draft(session), undefined)
  assert.deepEqual(
    app.sessions.history(session).map((x) => x.prompt),
    [prompt],
  )
})

test('same-batch and denied writes cannot reuse one check across stages, even on resume', async () => {
  await using dir = await temporary()
  await verifier(dir.path)
  const script = [[start], [build, plan(2)], [plan(3)], [plan(2)], [publish], [plan(3)]]
  const results: boolean[] = []
  await using task = await open(dir.path, {
    async approveFile({ path }) {
      return path === 'price.mjs'
    },
    model: {
      async complete() {
        const next = script.shift()
        return next ? { content: '', calls: next } : done
      },
    },
  })
  const { app } = task
  let checks = 0
  app.on('verification/end', () => {
    checks++
  })
  app.on('tool/end', ({ name }, result) => {
    if (name === 'plan') results.push(result.ok)
  })
  await assert.rejects(app.agent.run(prompt, { session }), /stage 3/i)
  assert.deepEqual(results, [true, false, false, true, false])
  assert.equal(checks, 1)
  await assert.rejects(readFile(join(dir.path, 'api.mjs')), { code: 'ENOENT' })
  assert.match(app.tasks.draft(session)!, /2\/3/)
  script.push([plan(3)])
  await assert.rejects(app.agent.run(app.tasks.draft(session)!, { session }), /stage 3/i)
  assert.equal(checks, 2)
  assert.equal(results.at(-1), false)
  assert.deepEqual(app.sessions.history(session), [])
})

test('only a confirmed edit in the current stage can use a passing recovery check', async () => {
  for (const interrupt of ['approval', 'before-plan', 'before-check']) {
    await using dir = await temporary()
    await writeFile(join(dir.path, 'verify.mjs'), 'export {}')
    const gate = plan(0, { steps: ['Build'], verify: [1] })
    const script = interrupt === 'before-plan' ? [build, gate] : [gate, build]
    const model = {
      async complete() {
        const next = script.shift()
        return next ? { content: '', calls: [next] } : done
      },
    }
    {
      const ctrl = new AbortController()
      await using first = await open(dir.path, {
        model,
        async approveFile() {
          if (interrupt === 'approval') ctrl.abort()
          return !ctrl.signal.aborted
        },
      })
      first.app.on('tool/end', ({ name }, result) => {
        if (result.ok && name === (interrupt === 'before-plan' ? 'plan' : 'write')) ctrl.abort()
      })
      await assert.rejects(
        first.app.agent.run(prompt, { session, signal: ctrl.signal }),
        (err: unknown) => ctrl.signal.aborted && /abort/i.test(errorText(err)),
      )
    }
    if (interrupt === 'approval')
      await assert.rejects(readFile(join(dir.path, 'price.mjs')), { code: 'ENOENT' })
    script.push(plan(1))
    await using retry = await open(dir.path, { model })
    const { app } = retry
    const run = app.agent.run(app.tasks.draft(session)!, { session })
    if (interrupt === 'before-check') {
      assert.equal((await run).answer, done.content)
      assert.equal(app.tasks.draft(session), undefined)
    } else {
      await assert.rejects(run, /stage 1/i, interrupt)
      assert.deepEqual(app.sessions.history(session), [])
    }
  }
})

test('an exec batch after acceptance rechecks once, including a peer mutating during the final answer', async () => {
  for (const peer of [false, true]) {
    await using dir = await temporary()
    await verifier(dir.path)
    const args = ['-e', 'require("node:fs").writeFileSync("price.mjs", "export const price = 11")']
    const run = call('run', { program: process.execPath, args })
    const batch = [run, { ...run, id: 'second' }]
    const script = [[plan(0, { steps: ['Build'], verify: [1] })], [build], [plan(1)]]
    let interfere: (() => Promise<void>) | undefined
    await using task = await open(dir.path, {
      allow: [[process.execPath, ...args]],
      model: {
        async complete() {
          const next = script.shift()
          if (next) return { content: '', calls: next }
          const other = interfere
          interfere = undefined
          await other?.()
          return done
        },
      },
    })
    const { app } = task
    if (peer)
      interfere = async () => {
        script.push(batch)
        await app.agent.run('Run scripts', { session: 'peer' })
      }
    else script.push(batch)
    const results: boolean[] = []
    app.on('verification/end', (ok) => {
      results.push(ok)
    })
    await assert.rejects(app.agent.run(prompt, { session }), (e: unknown) => {
      assert.match(errorText(e), /Verification failed/)
      return true
    })
    assert.deepEqual(results, [true, false])
    assert.match(app.tasks.draft(session)!, /0\/1/)
    assert.deepEqual(app.sessions.history(session), [])
    // An unrelated later pass cannot undo the revocation on its own.
    await writeFile(join(dir.path, 'price.mjs'), 'export const price = 10')
    script.push([plan(1)])
    await assert.rejects(app.agent.run(app.tasks.draft(session)!, { session }), /stage 1/i)
  }
})

test('cancelling a final check queued behind a peer approval does not wait for that approval', async () => {
  await using dir = await temporary()
  const stop = new AbortController()
  const paused = Promise.withResolvers<void>()
  const release = Promise.withResolvers<boolean>()
  const script = [plan(0, { steps: ['Build'], verify: [1] }), build, plan(1)]
  await using task = await open(dir.path, {
    verify: [process.execPath, '--version'],
    async approveFile({ path }) {
      if (path === 'price.mjs') return true
      paused.resolve()
      return release.promise
    },
    model: {
      async complete() {
        const next = script.shift()
        if (next) return { content: '', calls: [next] }
        await interfere()
        return done
      },
    },
  })
  const { app } = task
  let peer: Promise<unknown> | undefined
  async function interfere() {
    peer = app.tools.batch([publish], AbortSignal.timeout(5000))
    await paused.promise
  }
  app.on('agent/finalize', async () => {
    stop.abort()
  })
  const checks: boolean[] = []
  app.on('verification/end', (ok) => {
    checks.push(ok)
  })
  try {
    await assert.rejects(
      app.agent.run(prompt, { session, signal: stop.signal }),
      (err: unknown) => stop.signal.aborted && /abort/i.test(errorText(err)),
    )
    assert.deepEqual(checks, [true])
    assert.match(app.tasks.draft(session)!, /1\/1/)
  } finally {
    release.resolve(false)
    await peer
  }
})
