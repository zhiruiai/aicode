import { test } from 'node:test'
import { mkdtempDisposable, mkdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { text } from 'node:stream/consumers'
import type { AddressInfo } from 'node:net'

test('CLI talks to a loopback model with read-only access and private JSONL events', async (t) => {
  const server = createServer()
  const seen: string[] = []
  server.on('request', async (req, res) => {
    seen.push(req.url ?? '', req.headers.authorization ?? '')
    const body = JSON.parse(await text(req))
    const first = body.messages.length === 2
    if (first)
      seen.push(...body.tools.map((tool: { function: { name: string } }) => tool.function.name))
    else seen.push(body.messages.at(-1).content)
    const message = first
      ? {
          content: null,
          reasoning_content: 'private-reason',
          tool_calls: [
            {
              id: 'readme',
              function: { name: 'read', arguments: '{"path":"package.json","limit":2}' },
            },
          ],
        }
      : { content: 'ok!', reasoning_content: 'private-reason' }
    res.setHeader('content-type', 'application/json')
    res.end(
      JSON.stringify({ choices: [{ message, finish_reason: first ? 'tool_calls' : 'stop' }] }),
    )
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.close()
  })
  const { port } = server.address() as AddressInfo
  const { stdout, stderr } = await promisify(execFile)(
    process.execPath,
    ['src/cli.ts', '--json', 'inspect'],
    {
      env: {
        SYSTEMROOT: process.env.SYSTEMROOT,
        AICODE_PROVIDER: 'custom',
        AICODE_BASE_URL: `http://127.0.0.1:${port}/v1`,
        AICODE_API_KEY: '',
        DEEPSEEK_API_KEY: 'must-not-leak',
        AICODE_MODEL: 'local',
      },
    },
  )
  assert.equal(seen[0], '/v1/chat/completions')
  assert.equal(seen[1], '')
  assert.ok(seen.includes('read') && !seen.includes('edit') && !seen.includes('run'))
  assert.match(seen.at(-1) ?? '', /aicode-harness/)
  assert.doesNotMatch(stdout + stderr, /private-reason|must-not-leak/)
  const last = JSON.parse(stdout.trim().split('\n').at(-1) ?? '')
  assert.equal(last.type, 'done')
  assert.equal(last.answer, 'ok!')
  assert.equal(last.steps, 2)
})

test('CLI enables opt-in tools and restores a recorded edit without a model', async (t) => {
  await using home = await mkdtempDisposable(join(tmpdir(), 'aicode-cli-'))
  const root = join(home.path, 'project')
  await mkdir(root)
  const file = join(root, 'calc.ts')
  await writeFile(file, 'export const n = 41')
  const skill = join(home.path, 'SKILL.md')
  await writeFile(skill, '# Review changes')
  const seen: string[] = []
  const prompts: string[] = []
  const server = createServer(async (req, res) => {
    const body = JSON.parse(await text(req))
    prompts.push(body.messages[1].content)
    const first = body.messages.length === 2
    if (first)
      seen.push(...body.tools.map((tool: { function: { name: string } }) => tool.function.name))
    const message = first
      ? {
          content: '',
          tool_calls: [
            {
              id: 'e',
              function: {
                name: 'edit',
                arguments: JSON.stringify({ path: 'calc.ts', old: '41', new: '42' }),
              },
            },
          ],
        }
      : { content: 'fixed' }
    res.end(
      JSON.stringify({ choices: [{ message, finish_reason: first ? 'tool_calls' : 'stop' }] }),
    )
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.close()
  })
  const { port } = server.address() as AddressInfo
  async function cli(...args: string[]) {
    const env: NodeJS.ProcessEnv = {
      HOME: home.path,
      USERPROFILE: home.path,
      SYSTEMROOT: process.env.SYSTEMROOT,
    }
    if (args.includes('--write'))
      Object.assign(env, { AICODE_BASE_URL: `http://127.0.0.1:${port}`, AICODE_MODEL: 'test' })
    const result = await promisify(execFile)(
      process.execPath,
      ['src/cli.ts', '--root', root, ...args],
      { env },
    )
    return result.stdout.trim()
  }
  await cli('--write', '--snapshots', '--repo-map', '--team', '--skills', skill, 'fix')
  assert.match(prompts[0]!, /Repository map .*calc\.ts L1 n/)
  assert.doesNotMatch(prompts[0]!, /export const n = 41/)
  assert.doesNotMatch(prompts[1]!, /Repository map/)
  for (const tool of ['delegate', 'code', 'skill', 'edit']) assert.ok(seen.includes(tool))
  assert.ok(!seen.includes('run'))
  assert.equal(await readFile(file, 'utf8'), 'export const n = 42')
  assert.equal(JSON.parse(await cli('--history'))[0].status, 'applied')
  await cli('--recover')
  await cli('--undo')
  assert.equal(await readFile(file, 'utf8'), 'export const n = 41')
  assert.equal(JSON.parse(await cli('--history'))[0].status, 'undone')
})

test('RPC defaults to the named session and management operations work offline without credentials', async (t) => {
  await using home = await mkdtempDisposable(join(tmpdir(), 'aicode-rpc-cli-'))
  const server = createServer(async (req, res) => {
    const raw = await text(req)
    assert.match(raw, /question/)
    res.end(
      JSON.stringify({
        choices: [
          { message: { content: 'reply', reasoning_content: 'private' }, finish_reason: 'stop' },
        ],
      }),
    )
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.close()
  })
  const { port } = server.address() as AddressInfo
  const base = { SYSTEMROOT: process.env.SYSTEMROOT, HOME: home.path, USERPROFILE: home.path }
  const config = { ...base, AICODE_BASE_URL: `http://127.0.0.1:${port}`, AICODE_MODEL: 'local' }
  const cli = ['src/cli.ts', '--root', home.path]
  const { stdout } = await new Promise<{ stdout: string }>((resolve, reject) => {
    const task = execFile(
      process.execPath,
      [...cli, '--rpc', '--session', 'main'],
      { env: config },
      (error, stdout) => (error ? reject(error) : resolve({ stdout })),
    )
    task.stdin!.end(
      JSON.stringify({ jsonrpc: '2.0', method: 'run', id: 9, params: { prompt: 'question' } }) +
        '\n',
    )
  })
  const packets = stdout
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
  assert.equal(packets.at(-1).result.answer, 'reply')
  assert.doesNotMatch(stdout, /private/)
  async function offline(...args: string[]) {
    const result = await promisify(execFile)(process.execPath, [...cli, ...args], { env: base })
    return JSON.parse(result.stdout)
  }
  assert.deepEqual(await offline('--session', 'main', '--fork', 'draft', '--revision', '1'), {
    forked: 'draft',
  })
  assert.deepEqual(await offline('--sessions'), [
    { name: 'draft', turns: 1 },
    { name: 'main', turns: 1 },
  ])
  assert.deepEqual(await offline('--export', 'draft'), [{ prompt: 'question', answer: 'reply' }])
})

test('opt-in test-first CLI accepts a same-batch baseline, emits counts only and never writes a test file', async (t) => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'aicode-cli-cases-'))
  await writeFile(join(dir.path, 'api.ts'), 'export type Read = 0')
  let requests = 0
  const server = createServer(async (req, res) => {
    const body = JSON.parse(await text(req))
    const first = ++requests === 1
    const fn = (name: string, args: object) => ({
      id: name,
      function: { name, arguments: JSON.stringify(args) },
    })
    const message = first
      ? {
          content: '',
          tool_calls: [
            fn('type_cases', {
              setup: "import type {Read} from './api'",
              cases: [{ name: 'private-rule', actual: 'Read', expected: '1' }],
            }),
            fn('edit', { path: 'api.ts', old: '0', new: '1' }),
          ],
        }
      : { content: body.messages.at(-1).content.includes('1/1') ? 'done' : 'check missing' }
    res.end(
      JSON.stringify({ choices: [{ message, finish_reason: first ? 'tool_calls' : 'stop' }] }),
    )
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.close()
  })
  const port = (server.address() as AddressInfo).port
  const { stdout } = await promisify(execFile)(
    process.execPath,
    ['src/cli.ts', '--root', dir.path, '--test-first', '--json', '--steps', '2', '--write', 'fix'],
    {
      env: {
        SYSTEMROOT: process.env.SYSTEMROOT,
        HOME: dir.path,
        USERPROFILE: dir.path,
        AICODE_BASE_URL: 'http://127.0.0.1:' + port,
        AICODE_MODEL: 'test',
      },
    },
  )
  const messages = stdout
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
  assert.equal(requests, 2)
  assert.equal(messages.at(-1).answer, 'done')
  assert.deepEqual(
    messages.filter((m) => m.type === 'type_cases'),
    [
      { type: 'type_cases', phase: 'baseline', passed: 0, total: 1 },
      { type: 'type_cases', phase: 'recheck', passed: 1, total: 1 },
    ],
  )
  assert.doesNotMatch(stdout, /private-rule|import type/)
  assert.equal(await readFile(join(dir.path, 'api.ts'), 'utf8'), 'export type Read = 1')
})
