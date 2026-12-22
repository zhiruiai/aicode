import { once } from 'node:events'
import { createRequire } from 'node:module'
import { parentPort, workerData } from 'node:worker_threads'

// No host function or object crosses into QuickJS. Drain microtasks between JSON exchanges.
const bootstrap = String.raw`
const step = ((specs, run) => {
  const requests = [], waiting = [], lines = []
  const format = value => typeof value === 'string' ? value : JSON.stringify(value) ?? String(value)
  const text = value => {
    if (lines.length >= 1024) throw Error('Too many codemode output items')
    lines.push(format(value))
  }
  const log = (...values) => text(values.map(format).join(' '))
  const all = specs.map(({name, description}) => ({name, description}))
  const describe = name => specs.find(t => t.name === name)
  const search = (query, {limit = 8} = {}) => all.filter(t =>
    (t.name + ' ' + t.description).toLowerCase().includes(query.toLowerCase())).slice(0, limit)
  const exit = {}
  Object.assign(globalThis, {
    text, exit: () => { throw exit },
    console: { log, info: log, debug: log, warn: log, error: log },
    ALL_TOOLS: all,
    describeTool: async name => describe(name),
    searchTools: async (...args) => search(...args),
    api: async (...names) => names.length ? names.flatMap(n => describe(n) ?? search(n)) : all,
    tools: Object.fromEntries(specs.map(({name}) => [name, (args = {}) =>
      new Promise((resolve, reject) => {
        const json = JSON.stringify(args)
        if (requests.length >= 16) throw Error('Codemode call limit reached')
        requests.push({name, args: json})
        waiting.push(({ok, content}) => ok ? resolve(content) : reject(Error(content)))
      })
    ])),
  })
  let result
  run().then(value => {
    if (value !== undefined) text(value)
    result = { failed: false, output: lines.join('\n') }
  }).catch(error => {
    if (error !== exit) lines.push(String(error))
    result = { failed: error !== exit, output: lines.join('\n') }
  })
  return answers => {
    if (answers) {
      for (const answer of answers) waiting.shift()(answer)
      return
    }
    if (result) return JSON.stringify(result)
    if (!requests.length) throw Error('Codemode script did not settle')
    return JSON.stringify({ calls: requests.splice(0) })
  }
})`

async function main() {
  const port = parentPort!
  const { entry, code, specs } = workerData
  const module = await createRequire(import.meta.url)(entry).getQuickJS()
  const vm = module.newContext()
  vm.runtime.setMemoryLimit(16 * 1024 * 1024)
  vm.runtime.setMaxStackSize(512 * 1024)
  const deadline = Date.now() + 10000
  vm.runtime.setInterruptHandler(() => Date.now() >= deadline)
  function evaluate(source: string) {
    const result = vm.unwrapResult(vm.evalCode(source, 'codemode.js', { type: 'global' }))
    try {
      if (vm.typeof(result) === 'string') return vm.getString(result) as string
      return undefined
    } finally {
      result.dispose()
    }
  }
  try {
    evaluate(
      bootstrap + '(JSON.parse(' + JSON.stringify(specs) + '), async () => {\n' + code + '\n})',
    )
    for (;;) {
      if (vm.unwrapResult(vm.runtime.executePendingJobs(4096)) >= 4096)
        throw Error('Codemode job limit reached')
      const packet = evaluate('step()')
      if (!packet || Buffer.byteLength(packet) > 262144) throw Error('Invalid codemode output')
      port.postMessage(packet)
      const [reply] = await once(port, 'message')
      evaluate('step(JSON.parse(' + JSON.stringify(reply) + '))')
    }
  } finally {
    vm.dispose()
  }
}

await main()
