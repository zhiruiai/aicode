import type { Key } from 'node:readline'
import type { Screen, Block } from './screen.ts'
import type { Picker } from './picker.ts'

export class Reader {
  private saved = 0
  private screen: Screen
  private picker: Picker
  private log: Block[]
  blocks?: Block[]
  readonly hint = '↑↓ 滚动 · PgUp/PgDn 翻页 · Home/End 首尾 · Esc 返回'
  constructor(screen: Screen, picker: Picker, log: Block[]) {
    this.screen = screen
    this.picker = picker
    this.log = log
  }
  show(block: Block) {
    this.saved = this.screen.scroll
    this.screen.scroll = Number.MAX_SAFE_INTEGER
    this.blocks = [block]
  }
  browse(mode: 'search' | 'tools' | 'diff', query = '') {
    const choices = this.log
      .toReversed()
      .filter((block) => {
        if (mode === 'tools') return block.detail !== undefined
        if (mode === 'diff')
          return block.detail?.startsWith('--- ') || block.detail?.startsWith('@@')
        return true
      })
      .map((block) => ({
        label: block.text.replace(/\s+/g, ' ').slice(0, 300),
        search: block.text + '\n' + (block.detail ?? ''),
        choose: () => this.show(block),
      }))
    const titles = { search: '查找记录', tools: '工具与检查', diff: '文件审批记录' }
    this.picker.open(titles[mode], choices, query)
  }
  close() {
    if (!this.blocks) return
    this.blocks = undefined
    this.screen.scroll = this.saved
  }
  key({ name }: Key, rows: number) {
    if (!this.blocks) return false
    const page = Math.max(1, rows - 4)
    switch (name) {
      case 'escape':
      case 'q':
        this.close()
        break
      case 'home':
        this.screen.scroll = Number.MAX_SAFE_INTEGER
        break
      case 'end':
        this.screen.scroll = 0
        break
      case 'up':
      case 'k':
        this.screen.scroll++
        break
      case 'down':
      case 'j':
        this.screen.scroll--
        break
      case 'pageup':
        this.screen.scroll += page
        break
      case 'pagedown':
        this.screen.scroll -= page
        break
    }
    return true
  }
}
