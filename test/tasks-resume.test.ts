import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtempDisposable, readFile, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { createHarness, type HarnessOptions } from '../src/preset.ts'

const temporary = () => mkdtempDisposable(join(tmpdir(), 'aicode-resume-'))
const session = 'work'
const call = (name: string, args: object) => ({ id: name, name, arguments: JSON.stringify(args) })
const done = { content: 'done', calls: [] }
async function open(root: string, options: HarnessOptions) {
  const app = await createHarness({
    root,
    databasePath: join(root, 'session.db'),
    learn: false,
    tasks: true,
    write: true,
    verify: [process.execPath, '--check', 'parser.js'],
    ...options,
  })
  return { app, [Symbol.asyncDispose]: app.fiber.dispose }
}

test('a killed worker can continue a plan over two restarts without replaying writes or retaining private notes', async () => {
  await using dir = await temporary()
  const root = dir.path
  const prompt = '实现解析器，补充回归测试，复核。'
  const stages = [
    [call('plan', { steps: ['实现解析器', '补充回归测试', 'Review private material'], done: 0 })],
    [call('write', { path: 'parser.js', content: 'const parser = 1 // private source' })],
    [call('plan', { done: 1 })],
    [call('checkpoint', { note: 'private checkpoint' })],
  ]
  const worker = [
    'import { createHarness } from ' +
      JSON.stringify(new URL('../src/preset.ts', import.meta.url).href),
    'import { join } from "node:path"',
    'const root = process.argv[1], stages = ' + JSON.stringify(stages),
    'const app = await createHarness({root, databasePath:join(root,"session.db"), tasks:true, learn:false, write:true,',
    'verify:[process.execPath,"--check","parser.js"], model:{async complete(){',
    'if(!stages.length) process.exit(0); return {content:"", calls:stages.shift()} }}})',
    'app.on("tool/end", (_,r)=>{if(!r.ok) process.exit(1)})',
    'await app.agent.run(' + JSON.stringify(prompt) + ',{session:"work"})',
  ].join('\n')
  await promisify(execFile)(process.execPath, ['--input-type=module', '-e', worker, root], {
    timeout: 20000,
    windowsHide: true,
  })
  const approvals: string[] = []
  const events: string[] = []
  {
    let request = 0
    await using second = await open(root, {
      async approveFile({ path }) {
        approvals.push(path)
        return path === 'parser.test.js'
      },
      model: {
        async complete({ messages }) {
          switch (++request) {
            case 1:
              assert.match(messages[1]!.content, /Verification passed/)
              assert.match(messages[1]!.content, /Plan 1\/3 done.*补充回归测试.*Review/)
              assert.doesNotMatch(JSON.stringify(messages), /private/)
              return {
                content: '',
                calls: [call('write', { path: 'parser.test.js', content: '// covered' })],
              }
            case 2:
              return { content: '', calls: [call('plan', { done: 2 })] }
            case 3:
              assert.match(messages.at(-1)!.content, /Plan updated/)
              return { content: '', calls: [call('checkpoint', { note: 'private result' })] }
          }
          throw Error('second interruption')
        },
      },
    })
    second.app.on('task/plan', (plan) => {
      if (plan) events.push(plan.done + ':' + plan.steps.join('/'))
    })
    const draft = second.app.tasks.draft(session)!
    assert.match(draft, /检查点.*1\/3/)
    assert.doesNotMatch(draft, /private/)
    assert.deepEqual(events, [])
    await assert.rejects(second.app.agent.run(draft, { session }), /second interruption/)
  }
  assert.deepEqual(approvals, ['parser.test.js'])
  assert.deepEqual(events, ['1:实现解析器/补充回归测试/Review', '2:实现解析器/补充回归测试/Review'])
  assert.doesNotMatch((await readFile(join(root, 'session.db'))).toString(), /private/)
  await using third = await open(root, {
    write: false,
    model: {
      async complete({ messages }) {
        assert.match(messages[1]!.content, /Plan 2\/3 done.*Review/)
        assert.match(messages[1]!.content, /检查点.*2\/3/)
        assert.match(messages[1]!.content, /Verification passed/)
        return done
      },
    },
  })
  await third.app.agent.run(third.app.tasks.draft(session)!, { session })
  assert.equal(third.app.tasks.draft(session), undefined)
  assert.equal(third.app.sessions.history(session)[0]?.prompt, prompt)
  assert.equal(await readFile(join(root, 'parser.test.js'), 'utf8'), '// covered')
})

for (const state of ['changed', 'missing', 'unconfirmed']) {
  test('recheck on resume when the file is ' + state, async () => {
    await using dir = await temporary()
    const file = join(dir.path, 'parser.js')
    let step = 0
    const checks: boolean[] = []
    await using fixture = await open(dir.path, {
      model: {
        async complete({ messages }) {
          switch (++step) {
            case 1:
              return {
                content: '',
                calls: [call('write', { path: 'parser.js', content: 'let n=1' })],
              }
            case 2:
              throw Error('interrupted')
          }
          assert.match(messages[1]!.content, new RegExp(state + '.*parser\\.js', 'i'))
          assert.match(messages[1]!.content, /Verification failed/)
          return done
        },
      },
    })
    const { app } = fixture
    app.on('verification/end', (ok) => {
      checks.push(ok)
    })
    await assert.rejects(app.agent.run('create parser', { session }), /interrupted/)
    if (state === 'unconfirmed')
      app.db.exec("UPDATE task_drafts SET data=json_remove(data,'$.versions')")
    if (state === 'missing') await unlink(file)
    else await writeFile(file, 'let n=;')
    await assert.rejects(
      app.agent.run(app.tasks.draft(session)!, { session }),
      /Verification failed/,
    )
    assert.deepEqual(checks, [true, false])
    assert.match(app.tasks.draft(session)!, /上次项目检查未通过/)
    assert.deepEqual(app.sessions.history(session), [])
  })
}

test('another session mutating a dependency invalidates a passing project check', async () => {
  await using dir = await temporary()
  await writeFile(join(dir.path, 'dependency.js'), 'const value=1')
  let step = 0
  await using fixture = await open(dir.path, {
    verify: [process.execPath, '--check', 'dependency.js'],
    model: {
      async complete() {
        switch (++step) {
          case 1:
            return {
              content: '',
              calls: [call('write', { path: 'parser.js', content: 'let n=1' })],
            }
          case 2:
            throw Error('offline')
          case 3:
            return {
              content: '',
              calls: [call('edit', { path: 'dependency.js', old: '1', new: ';' })],
            }
          case 4:
            throw Error('second interruption')
        }
        return done
      },
    },
  })
  const { app } = fixture
  await assert.rejects(app.agent.run('create parser', { session }), /offline/)
  const draft = app.tasks.draft(session)!
  await assert.rejects(
    app.agent.run('edit dependency', { session: 'other' }),
    /second interruption/,
  )
  await assert.rejects(app.agent.run(draft, { session }), /Verification failed/)
})

test('a restarted checker detects changes outside the written files and still requires fresh approval', async () => {
  await using dir = await temporary()
  const dependency = join(dir.path, 'dependency.js')
  const verify = [process.execPath, '--check', 'dependency.js']
  await writeFile(dependency, 'let ready = true')
  {
    let step = 0
    await using first = await open(dir.path, {
      verify,
      async approveFile() {
        return true
      },
      model: {
        async complete() {
          if (step++) throw Error('offline')
          return {
            content: '',
            calls: [call('write', { path: 'parser.js', content: 'let x = 1' })],
          }
        },
      },
    })
    await assert.rejects(first.app.agent.run('implement parser', { session }), /offline/)
    assert.doesNotMatch(first.app.tasks.draft(session)!, /上次项目检查未通过/)
  }
  await writeFile(dependency, 'let ready = ;')
  const approvals: string[] = []
  let step = 0
  await using next = await open(dir.path, {
    verify,
    async approveFile({ path }) {
      approvals.push(path)
      return false
    },
    model: {
      async complete({ messages }) {
        if (step++) return done
        assert.match(messages[1]!.content, /Recorded file contents still match/)
        assert.match(messages[1]!.content, /Verification failed/)
        return {
          content: '',
          calls: [call('edit', { path: 'dependency.js', old: '= ;', new: '= true' })],
        }
      },
    },
  })
  const draft = next.app.tasks.draft(session)!
  assert.deepEqual(approvals, [])
  await assert.rejects(next.app.agent.run(draft, { session }), /Verification failed/)
  assert.deepEqual(approvals, ['dependency.js'])
  assert.equal(await readFile(dependency, 'utf8'), 'let ready = ;')
  const retry = next.app.tasks.draft(session)!
  assert.match(retry, /成功的写操作 1 次/)
  assert.match(retry, /未确认操作 1 次/)
  assert.match(retry, /上次项目检查未通过/)
})

test('edited instructions never retarget plan labels and failed or batched checkpoints are not durable', async () => {
  await using dir = await temporary()
  let step = 0
  const plans: (readonly string[])[] = []
  await using fixture = await open(dir.path, {
    verify: undefined,
    model: {
      async complete({ messages }) {
        switch (++step) {
          case 1:
            return {
              content: '',
              calls: [
                call('plan', { steps: ['alpha', 'bravo'], done: 1 }),
                call('checkpoint', { note: 'private batched note' }),
              ],
            }
          case 2:
            return { content: '', calls: [call('checkpoint', { note: '' })] }
          case 3:
            throw Error('offline')
          case 4:
            return { content: '', calls: [call('plan', { done: 2 })] }
          default:
            assert.match(messages.at(-1)!.content, /Plan updated/)
            return done
        }
      },
    },
  })
  const { app } = fixture
  await assert.rejects(app.agent.run('alpha bravo', { session }), /offline/)
  const draft = app.tasks.draft(session)!
  assert.doesNotMatch(draft, /检查点|private/)
  app.on('task/plan', (plan) => {
    if (plan) plans.push(plan.steps)
  })
  await app.agent.run(draft.replace('alpha bravo', 'other edits'), { session })
  assert.deepEqual(plans, [
    ['Step 1', 'Step 2'],
    ['Step 1', 'Step 2'],
  ])
})

test('eight-stage checkout survives failed checks, steering, cancellation and an external edit', async () => {
  await using dir = await temporary()
  const root = dir.path
  const stub = 'export function checkout() { return 0 }'
  await writeFile(join(root, 'checkout.ts'), stub)
  await writeFile(
    join(root, 'cart.test.mjs'),
    `import assert from 'node:assert/strict'
import { checkout } from './checkout.ts'
assert.equal(checkout([{ price: 125, qty: 2 }]), 750)
assert.equal(checkout([{ price: 1667, qty: 3 }]), 4501)
assert.throws(() => checkout([{ price: 1, qty: 0 }]), RangeError)`,
  )
  const discount = 'export const discount = (n: number) => n >= 5000 ? Math.floor(n / 10) : 0'
  const read = (path: string) => ({ ...call('read', { path }), id: path })
  const write = (path: string, content: string) => [call('write', { path, content })]
  const actions = {
    阅读验收用例: [read('cart.test.mjs'), read('checkout.ts')],
    声明订单行: write('line.ts', 'export type Line = { price: number, qty: number }'),
    校验数量并汇总: write(
      'subtotal.ts',
      `import type { Line } from './line.ts'
export const subtotal = (lines: Line[]) => lines.reduce((sum, { price, qty }) => {
  if (!Number.isInteger(qty) || qty <= 0) throw new RangeError("quantity")
  return sum + price * qty
}, 0)`,
    ),
    计算折扣: write('discount.ts', discount),
    计算运费: write(
      'shipping.ts',
      'export const shipping = (n: number) => n > 0 && n < 5000 ? 500 : 0',
    ),
    接入结算: [
      call('edit', {
        path: 'checkout.ts',
        old: stub,
        new: `import type { Line } from './line.ts'
import { subtotal } from './subtotal.ts'
import { discount } from './discount.ts'
import { shipping } from './shipping.ts'
export function checkout(lines: Line[]) {
  const n = subtotal(lines)
  return n - discount(n) + shipping(n)
}`,
      }),
    ],
    导出接口: write(
      'index.ts',
      `export { checkout } from './checkout.ts'
export type { Line } from './line.ts'`,
    ),
    补边界测试: write(
      'shipping.test.mjs',
      `import assert from 'node:assert/strict'
import { checkout } from './index.ts'
assert.equal(checkout([]), 0)
assert.equal(checkout([{ price: 4999, qty: 1 }]), 5499)
assert.equal(checkout([{ price: 5000, qty: 1 }]), 4500)`,
    ),
  }
  const steps = Object.keys(actions)
  const batches = Object.values(actions)
  const prompt =
    '按分结算，满 5000 免运费且减一成（折扣向下取整），否则运费 500。' + steps.join('，')
  const correction = '空订单不收运费。'
  // Each model starts at the restored SDK plan, without the previous transcript.
  function* script(start: number, stop: number): Generator<(typeof batches)[number], void, string> {
    if (!start) yield [call('plan', { steps, done: 0 })]
    if (start === 6) {
      const repair = call('edit', {
        path: 'discount.ts',
        version: 'read',
        old: 'Math.ceil',
        new: 'Math.floor',
      })
      assert.match(yield [repair], /Read it first/)
      assert.match(yield [read('discount.ts')], /region/)
      assert.match(yield [repair], /Verification passed/)
    }
    for (let step = start; step < stop; step++) {
      const result = yield batches[step]!
      if (step >= 5) assert.match(result, /Verification passed/)
      yield [call('plan', { done: step + 1 })]
    }
    if (stop < steps.length) yield [call('checkpoint', { note: 'private progress note' })]
  }
  const approved: string[] = []
  let previous = 0
  for (const stop of [3, 6, 8]) {
    const progress: number[] = []
    const controller = new AbortController()
    let response: ReturnType<typeof script> | undefined
    let steered = false
    await using fixture = await open(root, {
      checkCode: true,
      snapshots: true,
      verify: [process.execPath, '--test', '*.test.mjs'],
      async approveFile({ path }) {
        approved.push(path)
        return path !== 'cart.test.mjs'
      },
      model: {
        async complete({ messages }) {
          const last = messages.at(-1)!.content
          if (!response) {
            const start = progress.at(-1) ?? 0
            assert.equal(start, previous)
            if (start) {
              assert.ok(last.includes(correction))
              assert.match(last, /Verification failed/)
              assert.ok(last.includes(JSON.stringify(steps.slice(start))))
              assert.doesNotMatch(last, /private progress note/)
              if (start === 6) assert.match(last, /Changed: discount\.ts/)
            }
            response = script(start, stop)
          }
          const next = response.next(last)
          if (!next.done) return { content: '', calls: next.value }
          if (stop === 3) throw Error('disconnected')
          if (stop === 6) controller.abort(Error('operator stop'))
          return done
        },
      },
    })
    const { app } = fixture
    app.on('task/plan', (plan) => {
      if (plan) progress.push(plan.done)
    })
    const request = previous ? app.tasks.draft(session)! : prompt
    const run = app.agent.run(request, {
      session,
      signal: controller.signal,
      steer() {
        if (steered || progress.at(-1) !== 2) return
        steered = true
        return correction
      },
    })
    if (stop < steps.length) {
      await assert.rejects(run, stop === 3 ? /disconnected/ : /operator stop/)
      assert.deepEqual(app.sessions.history(session), [])
      const draft = app.tasks.draft(session)!
      assert.ok(draft.includes('检查点 ' + stop + '/8'))
      assert.equal(draft.includes('上次项目检查未通过'), stop === 3)
      if (stop === 6)
        await writeFile(
          join(root, 'discount.ts'),
          discount.replace('floor', 'ceil') + '\nexport const region = "AU"',
        )
    } else {
      assert.equal((await run).answer, 'done')
      assert.equal(app.tasks.draft(session), undefined)
      assert.deepEqual(
        app.sessions.history(session).map((row) => row.prompt),
        [prompt + '\n\n' + correction],
      )
    }
    assert.deepEqual(
      progress,
      Array.from({ length: stop - previous + 1 }, (_, i) => previous + i),
    )
    assert.deepEqual(
      app.history
        .list()
        .reverse()
        .map((row) => row.path),
      approved,
    )
    previous = stop
  }
  assert.deepEqual(approved, [
    'line.ts',
    'subtotal.ts',
    'discount.ts',
    'shipping.ts',
    'checkout.ts',
    'discount.ts',
    'index.ts',
    'shipping.test.mjs',
  ])
  const probe = `import { checkout } from './index.ts'
import { region } from './discount.ts'
console.log(region, checkout([{price:1200,qty:3},{price:710,qty:2}]))`
  const { stdout } = await promisify(execFile)(
    process.execPath,
    ['--input-type=module', '-e', probe],
    { cwd: root, windowsHide: true },
  )
  assert.equal(stdout.trim(), 'AU 4518')
})
