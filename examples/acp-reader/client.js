const $ = (id) => document.getElementById(id)
const headers = {
  authorization: 'Bearer ' + location.hash.slice(1),
  'content-type': 'application/json',
}
history.replaceState(null, '', '/')
const trace = (message) => {
  $('trace').textContent = ($('trace').textContent + message + '\n').slice(-4000)
}
async function request(path, prompt, signal) {
  const res = await fetch(path, {
    method: 'POST',
    headers,
    signal,
    body: JSON.stringify({ prompt }),
  })
  if (!res.ok) throw Error('连接不可用，请打开终端中的完整链接，并确认没有其他窗口正在运行。')
  return res
}
let running
$('run').onclick = async () => {
  if (running) return running.abort()
  const prompt = $('prompt').value.trim()
  if (!prompt) return
  running = new AbortController()
  $('run').textContent = '停止'
  $('status').textContent = '正在读取…'
  $('output').textContent = ''
  try {
    const res = await request('/ask', prompt, running.signal)
    let pending = '',
      complete = false
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader()
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      const rows = (pending + value).split('\n')
      pending = rows.pop()
      for (const line of rows) {
        const msg = JSON.parse(line)
        if (msg.error) throw Error(msg.error)
        if (msg.text) $('output').append(msg.text)
        if (msg.note) trace(msg.note)
        if (msg.done) complete = true
      }
    }
    if (!complete) throw Error('连接中断，查看终端后重启客户端。')
    $('status').textContent = '已结束'
  } catch (err) {
    $('status').textContent = running.signal.aborted ? '已请求停止' : err.message
  } finally {
    running = undefined
    $('run').textContent = '发送问题'
  }
}
request('/info')
  .then((r) => r.json())
  .then((info) => {
    $('mode').textContent = 'AICode ' + info.version
    $('cwd').textContent = info.cwd
    $('run').disabled = !info.model
    $('hint').textContent = info.model
      ? '问题和读取的代码可能发给配置的模型。关闭终端后会话消失。'
      : '离线浏览模式。指定项目和 --model 重启客户端后可提问。'
    $('output').textContent = info.model
      ? '已连接，可以发送问题。'
      : '已完成本地协议握手，没有请求模型。'
    trace('✓ initialize   ·   AICode ' + info.version + ' / ACP v1')
    trace('✓ session/new   ·   临时会话已建立')
  })
  .catch((err) => {
    $('output').textContent = err.message
  })
