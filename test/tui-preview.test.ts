import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import type { ImageAttachment } from '../src/contracts.ts'
import { Screen } from '../src/plugins/tui/screen.ts'

const png: ImageAttachment = {
  mimeType: 'image/png',
  data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
}
type View = Parameters<Screen['draw']>[0]
function display(env: NodeJS.ProcessEnv, isTTY = true) {
  const out = Object.assign(new PassThrough(), { columns: 90, rows: 24, isTTY })
  let raw = ''
  out.setEncoding('utf8').on('data', (s) => {
    raw += s
  })
  const screen = new Screen(out, 'mono', env)
  const view: View = {
    title: 'preview',
    status: 'attachments',
    editor: { text: 'draft', cursor: 5 },
    blocks: [],
    expanded: false,
    hint: 'send',
    images: [png],
  }
  screen.open()
  return {
    screen,
    out,
    draw(patch: Partial<View> = {}) {
      raw = ''
      screen.draw({ ...view, ...patch })
      return raw
    },
    close() {
      raw = ''
      screen.close()
      return raw
    },
  }
}

test('iTerm previews only pending attachments, with no retransmission while editing', () => {
  const t = display({ TERM_PROGRAM: 'iTerm.app' })
  const first = t.draw()
  assert(first.includes('\x1b]1337;File=inline=1;width='))
  assert(first.includes(':' + png.data + '\x07'))
  assert(!t.draw({ editor: { text: 'draft!', cursor: 6 } }).includes(png.data))
  const removed = t.draw({ images: undefined })
  assert(removed.includes('\x1b[2J'))
  assert(!removed.includes(png.data))
  t.close()
})

test('Kitty chunks PNG, suppresses replies, deletes only its own images before approval and on close', () => {
  const t = display({ TERM: 'xterm-kitty' })
  const data = Buffer.concat([Buffer.from(png.data, 'base64'), Buffer.alloc(5000)]).toString(
    'base64',
  )
  const images = [{ ...png, data }, png]
  const first = t.draw({ images })
  const chunks = Array.from(first.matchAll(/_G([^;]+);([\w+/=]+)/g))
  assert.equal(chunks.length, 3)
  assert(chunks.every((m) => m[1]!.includes('q=2')))
  assert.match(chunks[0]![1]!, /m=1/)
  assert.match(chunks[1]![1]!, /m=0/)
  assert.equal(chunks[0]![2]!.length, 4096)
  assert.equal(chunks[0]![2]! + chunks[1]![2]!, data)
  const review = t.draw({ images, review: { title: 'approval', body: 'safe' } })
  assert(!review.includes(png.data))
  assert(review.includes('F8'))
  const ids = Array.from(first.matchAll(/,i=(\d+),/g), (m) => m[1]!)
  assert.equal(new Set(ids).size, 2)
  for (const id of ids) assert(review.includes('d=I,i=' + id + ','))
  assert(!review.includes('d=A'))
  t.draw()
  assert.match(t.close(), /d=I,i=/)
})

test('only a recognized TTY can preview and invalid or over-budget payloads never enter controls', () => {
  const env = { TERM_PROGRAM: 'iTerm.app' }
  for (const t of [
    display(env, false),
    display({}),
    display({ ...env, TMUX: 'client' }),
    display({ ...env, TERM: 'screen' }),
  ]) {
    assert(!t.draw().includes(png.data))
    t.close()
  }
  const t = display(env)
  assert(!t.draw({ images: [{ ...png, data: png.data + '\x1b]52;c;X\x07' }] }).includes('\x1b]'))
  assert(!t.draw({ images: Array(4).fill(png) }).includes('\x1b]'))
  t.screen.inlineImages = false
  assert(!t.draw().includes(png.data))
  t.screen.inlineImages = true
  t.out.rows = 10
  assert(!t.draw().includes(png.data))
  t.close()
})
