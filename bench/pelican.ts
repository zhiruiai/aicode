import { createHash } from 'node:crypto'
import { mkdir, mkdtempDisposable, readdir, readFile, writeFile, lstat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { version } from '../src/index.ts'
import { broker, type Target } from './compare/broker.ts'
import { execute } from './compare/trial.ts'

// Simon Willison, https://simonwillison.net/2024/Oct/25/pelicans-on-a-bicycle/
export const prompt = 'Generate an SVG of a pelican riding a bicycle'
export const agents = ['aicode', 'pi', 'freehand', 'dsh'] as const
type Agent = (typeof agents)[number]

// Preserve nested SVG viewports. This only finds the fragment boundaries.
// The renderer is responsible for XML validation.
function inlineSvg(answer: string) {
  const tags =
    /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\/?svg(?=[\s/>])(?:[^>"']|"[^"]*"|'[^']*')*>/g
  let depth = 0
  let start = 0
  for (const tag of answer.matchAll(tags)) {
    const text = tag[0]
    if (text.startsWith('<!')) continue
    if (text.startsWith('</')) {
      if (!depth) continue
      depth--
    } else {
      if (!depth) start = tag.index
      if (!text.endsWith('/>')) depth++
    }
    if (!depth) return answer.slice(start, tag.index + text.length)
  }
  return undefined
}

// The original prompt does not require a file. Give priority to actual files,
// then extract the first SVG from the last complete answer. Never repair XML.
async function collect(root: string, answer: string) {
  const file = (await readdir(root)).filter((name) => /\.svg$/i.test(name)).sort()[0]
  if (file) {
    const path = join(root, file)
    const stat = await lstat(path)
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1048576) throw Error('Invalid output')
    return { source: 'file', data: await readFile(path) }
  }
  const match = inlineSvg(answer)
  if (match) return { source: 'answer', data: Buffer.from(match) }
  return undefined
}

export async function pelican(
  agent: Agent,
  round: number,
  target: Target,
  output: string,
  send?: typeof fetch,
) {
  if (
    !agents.includes(agent) ||
    !Number.isSafeInteger(round) ||
    round < 1 ||
    !target.key ||
    new URL(target.url).protocol !== 'https:'
  )
    throw Error('Invalid comparison settings')
  const dir = join(output, agent + '-' + round)
  await mkdir(output, { recursive: true })
  await mkdir(dir)
  await using tmp = await mkdtempDisposable(join(tmpdir(), 'aicode-pelican-'))
  const root = join(tmp.path, 'project')
  const home = join(tmp.path, 'home')
  await mkdir(root)
  await mkdir(home)
  const signal = AbortSignal.timeout(300000)
  let answer = ''
  await using service = await broker(target, signal, send, {
    onAnswer(text) {
      answer = text
    },
  })
  const start = performance.now()
  let completed = false
  let failed: string | undefined
  try {
    completed = await execute(agent, {
      root,
      home,
      signal,
      prompt,
      paths: [],
      svg: true,
      model: target.model,
      token: service.token,
      url: service.url,
    })
  } catch {
    failed = signal.aborted ? 'timeout' : 'execution'
  }
  const ms = Math.round(performance.now() - start)
  const result = await collect(root, service.stats.answered ? answer : '').catch(() => {
    failed = 'collection'
  })
  if (result && [target.key, service.token].some((secret) => result.data.includes(secret)))
    throw Error('Sensitive output')
  // Untrusted SVG is stored as inert text until reviewed in an isolated renderer.
  if (result) await writeFile(join(dir, 'original.svg.txt'), result.data, { flag: 'wx' })
  const record = {
    agent,
    round,
    version: agent === 'aicode' ? version : undefined,
    model: target.model,
    prompt,
    ms,
    ...service.stats,
    completed,
    failed,
    source: result?.source ?? 'none',
    bytes: result?.data.length ?? 0,
    sha256: result && createHash('sha256').update(result.data).digest('hex'),
  }
  await writeFile(join(dir, 'result.json'), JSON.stringify(record, null, 2) + '\n', { flag: 'wx' })
  return record
}

if (import.meta.main) {
  const { AICODE_BASE_URL: url, AICODE_API_KEY: key, AICODE_MODEL: model } = process.env
  const output = process.argv[2]
  if (!output || !url || !key || !model)
    throw Error('Use node bench/pelican.ts NEW_DIRECTORY with an HTTPS comparison gateway')
  await mkdir(output)
  for (const round of [1, 2]) {
    for (const agent of round === 1 ? agents : agents.toReversed()) {
      const row = await pelican(agent, round, { url, model, key }, output)
      console.log(JSON.stringify(row))
      if (!row.requests) throw Error('No provider requests for ' + agent)
      if (!row.completed || !row.answered || row.denied || !row.bytes) process.exitCode = 1
    }
  }
}
