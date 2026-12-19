import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempDisposable, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createHarness, type HarnessOptions } from '../src/preset.ts'
import { errorText } from '../src/shared.ts'

const temporary = () => mkdtempDisposable(join(tmpdir(), 'aicode-task-concurrency-'))
const session = 'shared'
const busy = (error: unknown) => /busy|already running/i.test(errorText(error))
const expired = (error: unknown) => /expired/.test(errorText(error))
const offline = {
  async complete() {
    throw Error('offline')
  },
}
function pausedModel() {
  const started = Promise.withResolvers<void>()
  const model: HarnessOptions['model'] = {
    async complete({ signal }) {
      started.resolve()
      await once(signal, 'abort')
      throw Error('interrupted')
    },
  }
  return { model, ready: started.promise }
}

async function open(root: string, options: Partial<HarnessOptions> = {}) {
  const ctx = await createHarness({
    root,
    databasePath: join(root, 'state.db'),
    tasks: true,
    learn: false,
    model: {
      async complete() {
        return { content: 'done', calls: [] }
      },
    },
    ...options,
  })
  return { ctx, [Symbol.asyncDispose]: ctx.fiber.dispose }
}

test('separate graphs cannot claim an active draft until cancellation and can use other sessions', async () => {
  await using dir = await temporary()
  const { model, ready } = pausedModel()
  await using owner = await open(dir.path, { model })
  await using peer = await open(dir.path)
  const abort = new AbortController()
  const run = owner.ctx.agent.run('keep my progress', { session, signal: abort.signal })
  try {
    await ready
    await assert.rejects(peer.ctx.agent.run('other work', { session }), busy)
    assert.equal(peer.ctx.tasks.draft(session), undefined)
    assert.equal((await peer.ctx.agent.run('unrelated', { session: 'other' })).answer, 'done')
  } finally {
    abort.abort()
    await assert.rejects(run, /interrupt|abort/i)
  }
  const draft = peer.ctx.tasks.draft(session)!
  assert.match(draft, /keep my progress/)
  await peer.ctx.agent.run(draft, { session })
  assert.equal(owner.ctx.tasks.draft(session), undefined)
})

test('a second process cannot claim an active first turn, then can recover a crash between publication and tool/end', async () => {
  await using dir = await temporary()
  let checks = 0,
    attempts = 0
  await using peer = await open(dir.path, {
    verify: [process.execPath, '--check', 'published.js'],
    model: {
      async complete() {
        attempts++
        return { content: 'done', calls: [] }
      },
    },
  })
  peer.ctx.on('verification/end', () => {
    checks++
  })
  const worker = `
    import {createHarness} from ${JSON.stringify(new URL('../src/preset.ts', import.meta.url).href)}
    import {join} from 'node:path'
    import {once} from 'node:events'
    const root=process.argv[1]
    const app=await createHarness({root,databasePath:join(root,'state.db'),tasks:true,learn:false,write:true,model:{
      async complete(){
        const go=once(process,'message')
        process.send('running')
        await go
        return {content:'',calls:[{name:'write',id:'x',arguments:JSON.stringify({path:'published.js',content:'const broken=;'})}]}
      }
    }})
    app.on('tool/end',(_call,result)=>process.exit(result.ok?78:79),true)
    await app.agent.run('restore after crash',{session:'shared'})
  `
  const child = spawn(process.execPath, ['--input-type=module', '-e', worker, dir.path], {
    windowsHide: true,
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    timeout: 15000,
  })
  const closed = once(child, 'close').then(([code]) => code)
  try {
    const ready = once(child, 'message').then(([text]) => text)
    assert.equal(await Promise.race([ready, closed]), 'running')
    await assert.rejects(peer.ctx.agent.run('do not replace the active draft', { session }), busy)
    assert.equal(attempts, 0)
    child.send('publish')
    assert.equal(await closed, 78)
  } finally {
    if (child.exitCode === null) child.kill()
    await closed
  }
  const draft = peer.ctx.tasks.draft(session)!
  assert.match(draft, /restore after crash/)
  assert.match(draft, /未确认操作 1/)
  assert.match(draft, /published\.js/)
  await assert.rejects(peer.ctx.agent.run(draft, { session }), /Verification failed/)
  assert.equal(checks, 1)
  assert.equal(attempts, 1)
  assert.equal(await readFile(join(dir.path, 'published.js'), 'utf8'), 'const broken=;')
  assert.deepEqual(peer.ctx.sessions.history(session), [])
})

test('a first-turn draft stays expired when its name is used and then renamed by a client without tasks', async () => {
  await using dir = await temporary()
  await using interrupted = await open(dir.path, { model: offline })
  await using other = await open(dir.path, { tasks: false })
  await assert.rejects(interrupted.ctx.agent.run('never revive this', { session }), /offline/)
  const old = interrupted.ctx.tasks.draft(session)!
  await other.ctx.agent.run('new conversation', { session })
  assert.equal(interrupted.ctx.tasks.draft(session), undefined)
  other.ctx.sessions.rename(session, 'archived')
  assert.equal(interrupted.ctx.tasks.draft(session), undefined)
  await assert.rejects(interrupted.ctx.agent.run(old, { session }), expired)
})

test('disposing a graph mid-request releases ownership before the same process reopens the workspace', async () => {
  await using dir = await temporary()
  const { model, ready } = pausedModel()
  const owner = await open(dir.path, { model })
  const run = assert.rejects(
    owner.ctx.agent.run('dispose while busy', { session }),
    /interrupt|abort/i,
  )
  await ready
  await owner.ctx.fiber.dispose()
  await run
  await using next = await open(dir.path)
  const draft = next.ctx.tasks.draft(session)
  assert.match(draft ?? '', /dispose while busy/)
  await next.ctx.agent.run(draft!, { session })
  assert.equal(next.ctx.tasks.draft(session), undefined)
})

test('advancing a session in a client without tasks prevents the stale owner from dispatching writes', async () => {
  await using dir = await temporary()
  const started = Promise.withResolvers<void>()
  const advance = Promise.withResolvers<void>()
  let step = 0
  const file = 'obsolete.txt'
  await using owner = await open(dir.path, {
    write: true,
    model: {
      async complete() {
        if (step++) return { content: 'done', calls: [] }
        started.resolve()
        await advance.promise
        return {
          content: '',
          calls: [
            {
              name: 'write',
              id: 'old',
              arguments: JSON.stringify({ path: file, content: 'wrong session' }),
            },
          ],
        }
      },
    },
  })
  await using peer = await open(dir.path, { tasks: false })
  await peer.ctx.agent.run('initial', { session })
  const run = owner.ctx.agent.run('owner', { session })
  try {
    await started.promise
    await peer.ctx.agent.run('newer', { session })
  } finally {
    advance.resolve()
  }
  await assert.rejects(run, (error) => /changed/.test(errorText(error)))
  await assert.rejects(readFile(join(dir.path, file)), { code: 'ENOENT' })
  assert.equal(owner.ctx.tasks.draft(session), undefined)
  assert.deepEqual(
    owner.ctx.sessions.history(session).map((row) => row.prompt),
    ['initial', 'newer'],
  )
})

test('plain rc.6 run IDs remain resumable and a recycled local PID cannot block recovery', async () => {
  await using dir = await temporary()
  await using owner = await open(dir.path, { model: offline })
  await assert.rejects(owner.ctx.agent.run('first attempt', { session }), /offline/)
  const original = owner.ctx.tasks.draft(session)!
  const id = owner.ctx.db.prepare('SELECT run FROM task_drafts').get()?.run
  assert.match(String(id), /^[0-9a-f-]{36}$/)
  await using next = await open(dir.path)
  assert.equal(next.ctx.tasks.draft(session), original)
  owner.ctx.db
    .prepare('UPDATE task_drafts SET run=?')
    .run(String(id) + ':' + process.pid + ':' + (performance.timeOrigin - 60000))
  assert.equal(next.ctx.tasks.draft(session), original)
  await next.ctx.agent.run(original, { session })
  assert.equal(owner.ctx.tasks.draft(session), undefined)
})

test('a stale copy cannot overwrite a newer draft at the same revision', async () => {
  await using dir = await temporary()
  await using owner = await open(dir.path, { model: offline })
  await using peer = await open(dir.path)
  await assert.rejects(owner.ctx.agent.run('first attempt', { session }), /offline/)
  const stale = peer.ctx.tasks.draft(session)!
  await assert.rejects(owner.ctx.agent.run('second attempt', { session }), /offline/)
  const fresh = peer.ctx.tasks.draft(session)!
  await assert.rejects(peer.ctx.agent.run(stale, { session }), expired)
  assert.equal(peer.ctx.tasks.draft(session), fresh)
  await peer.ctx.agent.run(fresh, { session })
  assert.equal(owner.ctx.sessions.history(session)[0]?.prompt, 'second attempt')
})

test('resuming after a successful project check does not replay the command', async () => {
  await using dir = await temporary()
  let step = 0,
    checks = 0
  await using app = await open(dir.path, {
    write: true,
    verify: [process.execPath, '--version'],
    model: {
      async complete() {
        if (!step++)
          return {
            content: '',
            calls: [
              {
                name: 'write',
                id: 'checked',
                arguments: JSON.stringify({ path: 'ok.txt', content: 'ok' }),
              },
            ],
          }
        if (step === 2) throw Error('offline')
        return { content: 'done', calls: [] }
      },
    },
  })
  app.ctx.on('verification/end', () => {
    checks++
  })
  await assert.rejects(app.ctx.agent.run('write one file', { session }), /offline/)
  assert.equal(checks, 1)
  await app.ctx.agent.run(app.ctx.tasks.draft(session)!, { session })
  assert.equal(checks, 1)
})
