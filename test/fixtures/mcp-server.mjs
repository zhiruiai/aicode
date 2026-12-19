import { createInterface } from 'node:readline'
import process from 'node:process'

const legacy = process.argv[2] === 'legacy'
const send = (message) =>
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\r\n')
const entry = (name) => ({
  name,
  description: 'Echo',
  inputSchema: { type: 'object', properties: { value: { type: 'string' } } },
})
let ready = false
const pending = new Set()
let cancelled = 0
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line)
  const reply = (result) => send({ id, result })
  const fail = () => send({ id, error: { code: -32601, message: 'Unknown method' } })
  const capabilities = { tools: {} }
  const modern = params?._meta?.['io.modelcontextprotocol/protocolVersion'] === '2026-07-28'
  if (method === 'server/discover') {
    if (legacy || !modern) fail()
    else reply({ supportedVersions: ['2026-07-28'], capabilities })
  } else if (legacy && method === 'initialize') {
    reply({ protocolVersion: '2025-06-18', capabilities })
  } else if (legacy && method === 'notifications/initialized') {
    ready = true
  } else if (method === 'notifications/cancelled' && pending.delete(params.requestId)) {
    cancelled++
    send({ id: params.requestId, result: { content: [{ type: 'text', text: 'late' }] } })
  } else if (legacy ? !ready || modern : !modern) {
    fail()
  } else if (method === 'tools/list') {
    if (!params.cursor) reply({ tools: [entry('hidden')], nextCursor: 'second' })
    else reply({ tools: [entry('test.echo')] })
  } else if (method === 'tools/call' && params.name === 'test.echo') {
    send({ method: 'notifications/message', params: { data: 'ignore' } })
    const text = params.arguments.value
    if (text === 'wait') pending.add(id)
    else if (text === 'count') reply({ content: [], structuredContent: { cancelled } })
    else if (text === 'none') reply({ content: [] })
    else if (text === 'bad') process.stdout.write('bad\n')
    else if (text === 'huge') process.stdout.write('x'.repeat(1024 * 1024 + 1))
    else if (text === 'exit') process.exit(1)
    else reply({ content: [{ type: 'text', text }], isError: text === 'fail' })
  } else fail()
}
