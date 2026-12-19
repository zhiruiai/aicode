import assert from 'node:assert/strict'
import { mkdtempDisposable, readFile, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { pelican } from '../bench/pelican.ts'

const target = { model: 'fixture', key: 'do-not-forward', url: 'https://fixture.invalid/v1' }
const svg =
  '<svg xmlns="http://www.w3.org/2000/svg"><!-- </svg> --><svg><circle r="4"/></svg></svg>'

function stream(...deltas: object[]) {
  const frames = deltas.map((delta, i) => {
    const last = i === deltas.length - 1
    const reason = 'tool_calls' in delta ? 'tool_calls' : 'stop'
    return (
      'data: ' +
      JSON.stringify({
        choices: [{ delta, finish_reason: last ? reason : null }],
        usage: last ? { prompt_tokens: 23, completion_tokens: 12 } : null,
      })
    )
  })
  return new Response([...frames, 'data: [DONE]', ''].join('\n\n'), {
    headers: { 'content-type': 'text/event-stream' },
  })
}

test('the pelican trial asks only the original question and preserves a streamed inline SVG', async () => {
  await using temp = await mkdtempDisposable(join(tmpdir(), 'pelican-inline-'))
  const requests: string[] = []
  const row = await pelican('aicode', 1, target, temp.path, async (_, init) => {
    requests.push(String(init?.body))
    return stream(
      { content: 'Here it is\n\x60\x60\x60svg\n<sv' },
      { content: svg.slice(3) + '\n\x60\x60\x60' },
    )
  })
  assert.equal(row.source, 'answer')
  assert.equal(row.requests, 1)
  assert.equal(row.output, 12)
  const request = JSON.parse(requests[0]!)
  assert.equal(request.max_tokens, 8192)
  assert.equal(request.messages.at(-1).content, 'Generate an SVG of a pelican riding a bicycle')
  const path = join(temp.path, 'aicode-1', 'original.svg.txt')
  assert.equal(await readFile(path, 'utf8'), svg)
  await assert.rejects(
    pelican('aicode', 1, target, temp.path, async () => stream()),
    { code: 'EEXIST' },
  )
})

test('a written SVG takes precedence over the model summary, even if the file is broken', async () => {
  await using temp = await mkdtempDisposable(join(tmpdir(), 'pelican-file-'))
  let requests = 0
  const row = await pelican('aicode', 1, target, temp.path, async () => {
    if (++requests > 1) return stream({ content: svg })
    const args = { path: 'bird on wheels.svg', content: '<svg>broken' }
    return stream({
      tool_calls: [
        { index: 0, id: 'w', function: { name: 'write', arguments: JSON.stringify(args) } },
      ],
    })
  })
  assert.equal(row.source, 'file')
  assert.equal(row.requests, 2)
  assert.equal(
    await readFile(join(temp.path, 'aicode-1', 'original.svg.txt'), 'utf8'),
    '<svg>broken',
  )
})

test('a claim of success without an SVG is recorded as a missing artifact', async () => {
  await using temp = await mkdtempDisposable(join(tmpdir(), 'pelican-missing-'))
  const row = await pelican('aicode', 1, target, temp.path, async () =>
    stream({ content: 'Saved bird.svg' }),
  )
  assert.equal(row.source, 'none')
  assert.equal(row.bytes, 0)
  assert.deepEqual(await readdir(join(temp.path, 'aicode-1')), ['result.json'])
})
