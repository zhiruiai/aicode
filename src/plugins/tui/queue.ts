import { clip } from '../../shared.ts'

// One in-memory queue per terminal. A session change can never retarget a pending prompt.
export class PromptQueue {
  private readonly waiting: { text: string; steer: boolean }[] = []
  private owner?: string
  private paused = false

  get count() {
    return this.waiting.length
  }

  status(session: string) {
    if (!this.count) return ''
    if (this.owner !== session) return '队列属于 ' + this.owner + ' · 已暂停'
    if (this.paused) return '已暂停 · /continue · ' + this.count + ' 项'
    const steering = this.waiting.filter((item) => item.steer).length
    return [
      steering && '纠偏 ' + steering,
      this.count > steering && '后续 ' + (this.count - steering),
    ]
      .filter(Boolean)
      .join(' · ')
  }

  add(session: string, text: string, steer = false) {
    if (this.count && this.owner !== session) return '请先切回队列所属会话'
    if (this.count >= 8) return '队列已满，草稿已保留'
    this.owner = session
    this.waiting.push({ text, steer })
    return ''
  }

  take(session: string, steeringOnly = false) {
    if (this.paused || session !== this.owner) return
    const index = this.waiting.findIndex((item) => item.steer)
    if (steeringOnly && index < 0) return
    return this.waiting.splice(Math.max(0, index), 1)[0]?.text
  }

  restore(session: string, draft: string, set: (value: string) => boolean) {
    if (!this.count || session !== this.owner) return '队列为空'
    const text = [...this.waiting.map((item) => item.text), draft].filter(Boolean).join('\n\n')
    if (!set(text)) return '合并后超长，队列和草稿已保留'
    this.remove('all')
    return '已取回待发消息 · 请检查后发送'
  }

  pause() {
    if (this.count) this.paused = true
  }

  resume(session: string) {
    if (this.count && session !== this.owner) throw Error('请先切回队列所属会话')
    this.paused = false
  }

  list() {
    return (
      this.waiting
        .map(({ text, steer }, i) => `${i + 1}. [${steer ? '纠偏' : '后续'}] ${clip(text, 180)}`)
        .join('\n') || '队列为空'
    )
  }

  remove(value: string) {
    if (value === 'all') this.waiting.length = 0
    else {
      const n = Number(value)
      if (!Number.isInteger(n) || n < 1 || n > this.count)
        throw Error('用法 /drop 序号 或 /drop all')
      this.waiting.splice(n - 1, 1)
    }
    if (!this.count) this.paused = false
    return this.list()
  }
}
