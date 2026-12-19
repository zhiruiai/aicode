/// <reference lib="dom" />
import type { WebState, WebEvent } from './index.ts'

const el = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T
const button = (id: string) => el<HTMLButtonElement>(id)
const input = el<HTMLTextAreaElement>('prompt')
const thread = el('thread')
const modal = el<HTMLDialogElement>('modal')
const send = button('send')
const authorization = 'Bearer ' + location.hash.slice(1)
let active: WebState | undefined
let task: AbortController | undefined
const drafts = new Map<string, string>()
let updating = false
let timer: number | undefined

function node(tag: string, content: string, style = '') {
  const element = document.createElement(tag)
  element.textContent = content
  element.className = style
  return element
}
const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error))
function notify(error: unknown) {
  const notice = el('notice')
  notice.textContent = errorMessage(error)
  notice.hidden = false
  window.clearTimeout(timer)
  timer = window.setTimeout(() => {
    notice.hidden = true
  }, 5500)
}
async function post(path: string, data: object = {}, signal?: AbortSignal) {
  const response = await fetch(path, {
    signal,
    method: 'POST',
    headers: { 'Content-Type': 'application/json', authorization },
    body: JSON.stringify(data),
  })
  if (!response.ok)
    throw Error(
      response.status === 403
        ? '访问链接已失效，请打开终端中的完整链接'
        : (await response.json()).error,
    )
  return response
}
function message(role: 'user' | 'assistant', value: string) {
  const entry = node('article', '', role)
  if (role === 'user') entry.textContent = value
  else renderAnswer(entry, value)
  thread.append(entry)
  return entry
}
function renderAnswer(entry: HTMLElement, value: string) {
  const pieces = value.split('```')
  entry.replaceChildren(
    ...pieces.map((s, i) =>
      i % 2 ? node('pre', s.replace(/^[\w.+-]*\r?\n/, '').trimEnd()) : document.createTextNode(s),
    ),
  )
}
function controls() {
  const disabled = !active || active.busy || !!task || updating
  input.readOnly = disabled
  send.disabled = !task && (disabled || !input.value.trim())
  send.setAttribute('aria-label', task ? '停止任务' : '发送任务')
  el('sendIcon').setAttribute('href', task ? '#stop' : '#up')
  button('forkButton').disabled = disabled || !active?.turns.length
  button('undoButton').disabled = button('create').disabled = disabled
  document.querySelectorAll<HTMLButtonElement>('#sessions button,#starters button').forEach((b) => {
    b.disabled = disabled
  })
}
function sessionName(name: string) {
  return /^[\da-f]{8}-[\da-f-]{27}$/i.test(name) ? '会话 ' + name.slice(0, 6) : name
}
function display(state: WebState, reset: boolean) {
  if (active && active.session !== state.session) {
    if (input.value) drafts.set(active.session, input.value)
    else drafts.delete(active.session)
    input.value = drafts.get(state.session) ?? ''
    reset = true
  }
  active = state
  el('title').textContent = sessionName(state.session)
  el('repo').textContent = state.root.split(/[\\/]/).at(-1) || state.root
  el('repo').title = state.root
  el('model').textContent = state.model
  el('access').textContent = state.access
  el('connection').classList.add('ready')
  el('connection').textContent = state.busy
    ? '其他窗口正在运行'
    : state.persistent
      ? '本地会话已连接'
      : '临时会话已连接'
  const list = state.sessions
  if (!list.some((s) => s.name === state.session)) list.unshift({ name: state.session, turns: 0 })
  el('count').textContent = String(list.length)
  el('sessions').replaceChildren(
    ...list.map(({ name, turns }) => {
      const item = document.createElement('button')
      const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
      const use = document.createElementNS(icon.namespaceURI, 'use')
      use.setAttribute('href', '#chat')
      icon.append(use)
      item.append(
        icon,
        node('span', sessionName(name)),
        node('small', turns ? String(turns) + ' 轮' : '新建'),
      )
      item.title = name
      if (name === state.session) {
        item.className = 'selected'
        item.setAttribute('aria-current', 'true')
      } else item.onclick = () => void command('/switch ' + name)
      return item
    }),
  )
  el('tools').replaceChildren(...state.tools.map((t) => node('span', t)))
  const changes = state.changes ?? []
  el('changes').replaceChildren(
    ...changes.map((c) =>
      node(
        'div',
        c.path +
          ' · ' +
          {
            applied: '已保存',
            undone: '已撤销',
            cancelled: '已取消',
            undoing: '撤销中',
            pending: '待处理',
          }[c.status],
      ),
    ),
  )
  if (!changes.length) el('changes').textContent = '暂无改动'
  button('undoButton').hidden = !state.undo
  if (reset) {
    thread.replaceChildren()
    el('activity').replaceChildren()
    el('stats').textContent = '暂无运行中的任务'
    el('hint').textContent = 'Enter 发送 · Shift + Enter 换行'
    el('center').classList.toggle('empty', !state.turns.length)
    for (const turn of state.turns) {
      message('user', turn.prompt)
      message('assistant', turn.answer)
    }
    thread.scrollTop = thread.scrollHeight
  }
  controls()
}
async function refresh(reset = true) {
  try {
    const state: WebState = await (await post('/state')).json()
    display(state, reset)
    if (state.busy) window.setTimeout(() => void refresh(), 900)
  } catch (error) {
    active = undefined
    controls()
    el('connection').classList.remove('ready')
    el('connection').textContent = '未连接'
    notify(error)
  }
}
function ask(title: string, label: string, detail?: string) {
  const name = el<HTMLInputElement>('name')
  name.hidden = detail !== undefined
  name.value = ''
  name.placeholder = label === '创建' ? '会话名称，留空自动生成' : '填写分支名称'
  name.required = !name.hidden && label !== '创建'
  el('question').textContent = title
  el('accept').textContent = label
  el('diff').hidden = !detail
  el('diff').replaceChildren(
    ...(detail ?? '')
      .split('\n')
      .map((line) =>
        node(
          'span',
          line || ' ',
          line.startsWith('+') ? 'pass' : line.startsWith('-') ? 'failure' : '',
        ),
      ),
  )
  modal.returnValue = 'no'
  modal.showModal()
  if (name.hidden) button('reject').focus()
  else name.focus()
  return new Promise<string | undefined>((resolve) => {
    modal.addEventListener(
      'close',
      () => resolve(modal.returnValue === 'yes' ? name.value.trim() : undefined),
      { once: true },
    )
  })
}
async function command(line: string) {
  if (updating || task || !active || active.busy) return
  updating = true
  controls()
  try {
    await post('/command', {
      line: line.trim(),
      session: active.session,
      revision: active.revision,
      changeId: line === '/undo' ? active.undo?.id : undefined,
    })
    el('nav').classList.remove('visible')
    if (line === '/undo') notify('已撤销文件改动')
    await refresh(line !== '/undo')
  } catch (error) {
    notify(error)
    await refresh()
  } finally {
    updating = false
    controls()
  }
}
async function nameSession(fork: boolean) {
  const name = await ask(fork ? '从当前会话创建分支' : '新建会话', fork ? '创建分支' : '创建')
  if (name !== undefined) await command((fork ? '/fork ' : '/new ') + name)
}
async function undo() {
  const change = active?.undo
  if (!change) return
  if (
    (await ask(
      '撤销最近一次改动？',
      '撤销',
      (change.kind === 'create' ? '删除新建文件 ' : '恢复编辑前内容 ') + change.path,
    )) !== undefined
  )
    await command('/undo')
}
async function approval(event: Extract<WebEvent, { type: 'approval' }>) {
  const owner = task
  const answer = await ask(event.title, '允许一次', event.detail)
  if (owner && task === owner)
    try {
      await post('/decision', { id: event.id, accept: answer !== undefined })
    } catch (error) {
      owner.abort()
      throw error
    }
}

function note(content: string, style = '') {
  thread.append(node('div', content, 'note ' + style))
  el('activity').append(node('div', content, 'note ' + style))
}
async function stream(response: Response) {
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader()
  let part = ''
  let output: HTMLElement | undefined
  function onEvent(event: WebEvent) {
    const bottom = thread.scrollTop + thread.clientHeight >= thread.scrollHeight - 64
    switch (event.type) {
      case 'step':
        el('stats').textContent =
          `第 ${event.step} 步 · 上下文 ${event.contextTokens.toLocaleString()} tokens`
        el('hint').textContent = el('stats').textContent
        break
      case 'text':
        output ??= message('assistant', '')
        output.append(event.text)
        break
      case 'tools':
        output = undefined
        note('调用工具 · ' + event.names.join('、'))
        break
      case 'results': {
        const failed = event.ok.filter((ok) => !ok).length
        if (failed) note(`${failed} 项工具调用失败`, 'failure')
        break
      }
      case 'worker':
        note(`#${event.index} · ${event.role} · ${event.status}`)
        break
      case 'advice':
        note(event.message)
        break
      case 'check':
        note(
          (event.summary ?? event.name) + (event.detail ? '\n' + event.detail : ''),
          event.ok ? 'pass' : 'failure',
        )
        break
      case 'approval':
        void approval(event).catch(notify)
        break
      case 'error':
        throw new Error(event.message)
      case 'done': {
        renderAnswer(output ?? message('assistant', ''), event.answer)
        const usage = event.usage
        el('hint').textContent = el('stats').textContent =
          `${event.steps} 步 · ${(event.ms / 1000).toFixed(1)}s · ${event.estimated ? '约 ' : ''}${(usage.input + usage.output).toLocaleString()} tokens`
        el('activity').append(
          node('div', `输入 ${usage.input} · 输出 ${usage.output} · 缓存 ${usage.cached}`, 'note'),
        )
        break
      }
    }
    if (bottom) thread.scrollTop = thread.scrollHeight
  }
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) throw Error('任务连接中断，请检查工作区')
      const lines = (part + value).split('\n')
      part = lines.pop()!
      for (const line of lines) {
        const event: WebEvent = JSON.parse(line)
        onEvent(event)
        if (event.type === 'done') return
      }
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
}
async function submit() {
  if (task) {
    task.abort()
    return
  }
  const draft = input.value
  const prompt = draft.trim()
  if (!prompt || input.readOnly || !active) return
  task = new AbortController()
  controls()
  el('center').classList.remove('empty')
  el('activity').replaceChildren()
  el('hint').textContent = el('stats').textContent = '正在准备任务…'
  message('user', prompt)
  thread.scrollTop = thread.scrollHeight
  let accepted = false
  try {
    const response = await post(
      '/run',
      { prompt, session: active.session, revision: active.revision },
      task.signal,
    )
    accepted = true
    input.value = ''
    await stream(response)
  } catch (error) {
    const issue = task.signal.aborted ? '已停止任务' : errorMessage(error)
    if (!accepted) notify(issue)
    else {
      input.value = draft
      note(issue, 'failure')
      el('hint').textContent = el('stats').textContent = '已恢复草稿，请先核对工作区改动'
    }
  } finally {
    task = undefined
    if (modal.open) modal.close('no')
    updating = true
    controls()
    await refresh(!accepted)
    updating = false
    controls()
    input.focus()
  }
}
button('reject').onclick = () => modal.close('no')
button('undoButton').onclick = () => void undo()
button('create').onclick = () => void nameSession(false)
button('forkButton').onclick = () => void nameSession(true)
button('toggle').onclick = () => {
  el('info').hidden = !el('info').hidden
  el('nav').classList.remove('visible')
}
button('closeInfo').onclick = () => {
  el('info').hidden = true
}
button('menu').onclick = () => {
  el('nav').classList.toggle('visible')
  el('info').hidden = true
}
button('theme').onclick = () => {
  document.documentElement.classList.toggle('dark')
}
document.querySelectorAll<HTMLButtonElement>('[data-task]').forEach((b) => {
  b.onclick = () => {
    input.value = b.dataset.task!
    controls()
    input.focus()
  }
})
document.addEventListener('keydown', (e) => {
  if (e.altKey && e.key.toLowerCase() === 'n' && !modal.open) {
    e.preventDefault()
    button('create').click()
  }
  if (e.key === 'Escape' && !modal.open) {
    el('nav').classList.remove('visible')
    el('info').hidden = true
  }
})
input.oninput = controls
input.onkeydown = (e) => {
  if (!input.readOnly && e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault()
    if (!e.repeat) input.form!.requestSubmit()
  }
}
input.form!.onsubmit = (e) => {
  e.preventDefault()
  void submit().catch(notify)
}
void refresh()
