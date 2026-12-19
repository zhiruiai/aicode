import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { stripVTControlCharacters } from 'node:util'
import { createHarness, interactive } from '../src/index.ts'
import { tui } from '../src/plugins/tui/index.ts'
import { Screen } from '../src/plugins/tui/screen.ts'

const on = '\x1b[?1000h'
const off = '\x1b[?1000l'
const wheelUp = '\x1b[<64;5;6M'
const wheelDown = '\x1b[<65;5;6M'
const click = '\x1b[<0;4;6M\x1b[<0;4;6m'

test('mouse targets only visible menu rows, including scrolled and inline choices', () => {
  const output = Object.assign(new PassThrough(), { columns: 80, rows: 12 })
  const screen = new Screen(output, 'mono')
  screen.mouse = true
  screen.open()
  const items = Array.from({ length: 20 }, (_, i) => String(i))
  const menu = { title: 'Pick', items, selected: 10, query: '' }
  const view = {
    title: 'test',
    status: 'ready',
    hint: '',
    editor: { text: '', cursor: 0 },
    blocks: [],
    expanded: false,
    menu,
  }
  screen.draw(view)
  screen.point({ x: 4, y: 4, wheel: 0 })
  assert.equal(menu.selected, 10)
  screen.point({ x: 4, y: 5, wheel: 0 })
  assert.equal(menu.selected, 8)
  screen.point({ x: 4, y: 6, wheel: 1 })
  assert.equal(menu.selected, 9)
  let selected = -1
  screen.draw({
    ...view,
    menu: {
      title: 'Inline',
      items: items.slice(0, 3),
      selected: 0,
      inline: true,
      focus(index: number) {
        selected = index
      },
    },
  })
  screen.point({ x: 4, y: 6, wheel: 0 })
  assert.equal(selected, 2)
  screen.close()
})

async function terminal(mouse?: boolean) {
  const input = Object.assign(new PassThrough(), {
    isRaw: false,
    setRawMode(flag: boolean) {
      this.isRaw = flag
    },
  })
  const output = Object.assign(new PassThrough(), { columns: 90, rows: 16 })
  let raw = ''
  output.setEncoding('utf8').on('data', (s) => {
    raw += s
  })
  const ui = tui({
    root: process.cwd(),
    model: 'mock',
    access: 'read',
    persistent: false,
    preferences: { mouse, profile: 'pi' },
  })
  const prompts: string[] = []
  const app = await createHarness({
    model: {
      async complete({ messages }) {
        prompts.push(messages.at(-1)!.content)
        return { content: 'done', calls: [] }
      },
    },
    plugins: [interactive('main'), ui.plugin],
  })
  const stop = new AbortController()
  const job = ui.run(stop.signal, input, output)
  return {
    input,
    output,
    app,
    prompts,
    ui,
    get raw() {
      return raw
    },
    get text() {
      return stripVTControlCharacters(raw)
    },
    clear() {
      raw = ''
    },
    async [Symbol.asyncDispose]() {
      stop.abort()
      await job
      await app.fiber.dispose()
    },
  }
}

test('mouse mode is opt-in, framed across packets and restored when leaving', async () => {
  {
    await using plain = await terminal()
    assert(!plain.raw.includes(on))
    plain.input.write('before' + wheelUp + 'after\r')
    await wait(40)
    assert.deepEqual(plain.prompts, ['beforeafter'])
  }
  const term = await terminal(true)
  {
    await using live = term
    assert(live.raw.includes(on))
    assert(live.raw.includes('\x1b[?1006h'))
    for (let i = 0; i < 20; i++) live.app.ui.notify('entry-' + i)
    live.output.emit('resize')
    live.clear()
    live.input.write('draft' + wheelUp.slice(0, 5))
    live.input.write(wheelUp.slice(5))
    await wait(40)
    assert.match(live.text, /↕ 3/)
    live.input.write(wheelDown + '\r')
    await wait(40)
    assert.deepEqual(live.prompts, ['draft'])
  }
  assert(term.raw.includes(off))
  assert(term.raw.includes('\x1b[?1006l'))
})

test('clicks only focus, approvals remain keyboard-only and pasted reports stay inert', async () => {
  await using term = await terminal(true)
  const pick = term.app.ui.select('Pick', ['alpha', 'beta', 'gamma'])
  term.output.emit('resize')
  term.input.write(click)
  term.output.emit('resize')
  assert.match(term.text, /› beta/)
  term.input.write('\r')
  assert.equal(await pick, 1)
  let approved: boolean | undefined
  term.app.dialog.add('inspect', 'mock approval', async () => {
    approved = await term.ui.approveCommand(Array(24).fill('check'), new AbortController().signal)
    return 'finished'
  })
  term.input.write('/inspect\r')
  term.clear()
  term.input.write(click + wheelDown + '\x1b[200~' + wheelDown + '\x1b[201~')
  term.output.emit('resize')
  assert.match(term.text, /4–16 \/ 26/)
  await wait(30)
  assert.equal(approved, undefined)
  term.input.write('\r')
  await wait(30)
  assert.equal(approved, false)
  assert.equal(term.prompts.length, 0)
})
