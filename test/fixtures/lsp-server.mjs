import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import process from 'node:process'
import { setImmediate } from 'node:timers/promises'
import { URL } from 'node:url'
import { Buffer } from 'node:buffer'

function frame(message) {
  const body = JSON.stringify({ jsonrpc: '2.0', ...message })
  return Buffer.from(
    `Content-Length: ${Buffer.byteLength(body)}\r\nContent-Type: application/vscode-jsonrpc; charset=utf-8\r\n\r\n${body}`,
  )
}

const documents = new Map()
let ready = false
let stopped = false
let cancelled = 0
async function handle({ method, params, id }) {
  const uri = params?.textDocument?.uri
  let result = null
  if (method === 'initialize') {
    if (process.argv[2] === 'huge') return process.stdout.write('Content-Length: 1048577\r\n\r\n')
    assert.deepEqual(params.capabilities.general.positionEncodings, ['utf-16'])
    result = {
      capabilities: {
        textDocumentSync: 2,
        hoverProvider: true,
        definitionProvider: true,
        referencesProvider: true,
      },
    }
  } else if (method === 'initialized') ready = true
  else if (method === 'shutdown') {
    assert.equal(documents.size, 0)
    stopped = true
  } else if (method === 'exit') {
    assert.ok(stopped)
    writeFileSync('stopped', 'yes')
  } else if (method === '$/cancelRequest') cancelled++
  else if (method === 'textDocument/didOpen') {
    assert.ok(ready && !documents.has(uri))
    assert.equal(params.textDocument.languageId, 'typescript')
    documents.set(uri, params.textDocument.text)
  } else if (method === 'textDocument/didClose') assert.ok(documents.delete(uri))
  else {
    assert.ok(documents.has(uri))
    const start = params.position
    const range = { start, end: start }
    if (method === 'textDocument/hover') {
      if (documents.get(uri) === 'wait') return
      result = {
        contents: [
          { language: 'typescript', value: documents.get(uri) },
          `${start.line}:${start.character} cancelled=${cancelled}`,
        ],
      }
    } else if (method === 'textDocument/definition') {
      result = [{ targetUri: uri, targetRange: range, targetSelectionRange: range }]
    } else if (method === 'textDocument/references') {
      assert.equal(params.context.includeDeclaration, true)
      result = [
        { uri, range },
        { uri: new URL('../outside.ts', uri).href, range },
        { uri: new URL('.env', uri).href, range },
      ]
    } else throw new Error(method)
  }
  if (id === undefined) return
  const bytes = frame({ id, result })
  process.stdout.write(bytes.subarray(0, 5))
  await setImmediate()
  process.stdout.write(
    Buffer.concat([
      bytes.subarray(5),
      frame({ method: 'window/logMessage', params: { message: 'ok' } }),
    ]),
  )
}

let pending = Buffer.alloc(0)
for await (const chunk of process.stdin) {
  pending = Buffer.concat([pending, chunk])
  for (;;) {
    const split = pending.indexOf('\r\n\r\n')
    if (split < 0) break
    const size = Number(pending.toString('ascii', 0, split).split(':')[1])
    const end = split + 4 + size
    if (pending.length < end) break
    await handle(JSON.parse(pending.toString('utf8', split + 4, end)))
    pending = pending.subarray(end)
  }
}
