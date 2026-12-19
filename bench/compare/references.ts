import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { lstat, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'
import type { ReferenceOptions } from './options.ts'

const execute = promisify(execFile)
const base = 'http://127.0.0.1:18080/v1'

// No host network, mounts, API keys or broker tokens are visible in the container.
// Only the fixed chat endpoint has a relay. Run it as a different uid from the CLI.
const relay = String.raw`
import http.server as http, json, sys
class Chat(http.BaseHTTPRequestHandler):
    def do_POST(self):
        size = int(self.headers.get('Content-Length', 0))
        if self.path != '/v1/chat/completions' or not 0 < size <= 1048576:
            return self.send_error(400)
        request = self.rfile.read(size)
        print(json.dumps(json.loads(request), ensure_ascii=False, separators=(',', ':')), flush=True)
        status, stream, body = json.loads(sys.stdin.readline())
        data = body.encode()
        self.send_response(status)
        self.send_header('Content-Type', 'text/event-stream' if stream else 'application/json')
        self.send_header('Content-Length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)
server = http.HTTPServer(('127.0.0.1', 18080), Chat)
print('ready', flush=True)
server.serve_forever()
`

// Exchange file contents, never archives or host paths. After the CLI exits,
// inspect each approved name through its directory descriptor without following
// symlinks. An extra file, directory, hard link or missing file rejects the trial.
const run = String.raw`
import json, os, stat, subprocess, sys
paths, texts, command, patch, svg = json.load(sys.stdin)
root = '/tmp/work'
os.makedirs('/tmp/home/.dsh')
os.mkdir(root)
os.chdir(root)
if patch:
    with open('/tmp/home/.dsh/cordis.patch.yml', 'w') as f:
        json.dump(patch, f)
nested = any('/' in path for path in paths)
if nested:
    os.mkdir('source')
for path, text in zip(paths, texts):
    with open(path, 'x', encoding='utf8') as f:
        f.write(text)
rc = subprocess.call(command, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
directory = os.O_DIRECTORY | os.O_NOFOLLOW
top = os.open(root, directory)
if svg:
    paths = sorted(name for name in os.listdir(top) if name.lower().endswith('.svg'))[:1]
folders = {'': top}
if nested:
    folders['source'] = os.open('source', directory, dir_fd=top)
for folder, fd in folders.items():
    names = {os.path.basename(path) for path in paths if os.path.dirname(path) == folder}
    if nested and not folder:
        names.add('source')
    if not svg and set(os.listdir(fd)) != names:
        sys.exit(1)
result = []
for path in paths:
    folder, name = os.path.split(path)
    fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=folders[folder])
    info = os.fstat(fd)
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > 1048576:
        sys.exit(1)
    with os.fdopen(fd, 'rb') as f:
        result.append(f.read(1048577).decode('utf8'))
print(json.dumps([rc, result], ensure_ascii=False))
`

function settings(model: string) {
  const local = {
    api: 'openai-completions',
    apiKeyEnv: 'LOCAL_KEY',
    baseURL: base,
    models: [{ id: model, name: model, contextWindow: 131072 }],
    retryPolicy: { mode: 'normal', maxRetries: 0 },
  }
  const disabled = [
    'tool-bash',
    'tool-pwsh',
    'tool-jobs',
    'tool-web',
    'tool-skill',
    'tool-agent-team',
    'tool-subagent',
    'tool-subagent-fork',
    'tool-subagent-control',
    'tool-workflow',
    'tool-plugin-manager',
    'tool-goal',
    'tool-todo',
    'tool-fs-search',
    'workflow-ptc',
    'session-title-llm',
    'session-telemetry-otel',
    'web-search-deepseek',
    'web-deepseek-api',
    'web-fetch-http',
  ]
  return [
    { id: 'llm-pi-ai', config: { providers: { local } } },
    { id: 'agent-default-model', config: { provider: 'local', model } },
    ...disabled.map((id) => ({ id, disabled: true })),
  ]
}

export async function reference(
  which: 'freehand' | 'dsh',
  opts: ReferenceOptions,
): Promise<boolean> {
  const { paths, root, home, url, token, signal, model, prompt } = opts
  signal.throwIfAborted()
  const image = process.env['AICODE_COMPARE_' + which.toUpperCase() + '_IMAGE']
  if (!image || !/^[a-z0-9][a-z0-9_.:/@-]+$/.test(image))
    throw Error('Set the local reference image for ' + which)
  if (!/^http:\/\/127\.0\.0\.1:\d+\/v1$/.test(url)) throw Error('Expected a loopback broker')
  if (
    opts.svg
      ? paths.length !== 0
      : !paths.length || !paths.every((path) => /^(?:source\/)?[\w.-]+\.ts$/.test(path))
  )
    throw Error('Unexpected fixture path')
  const folders = [root]
  if (paths.some((path) => path.includes('/'))) folders.push(join(root, 'source'))
  for (const folder of folders) {
    if (!(await lstat(folder)).isDirectory()) throw Error('Expected fixture directory')
  }
  const texts = await Promise.all(
    paths.map(async (path) => {
      const file = join(root, path)
      const info = await lstat(file)
      if (!info.isFile() || info.nlink !== 1 || info.size > 1048576)
        throw Error('Unexpected fixture file')
      return readFile(file, 'utf8')
    }),
  )
  const freehand = which === 'freehand'
  const command = freehand
    ? [
        'python',
        '-P',
        '-s',
        '-m',
        'freehand',
        '--provider',
        'openai-chat',
        '--model',
        model,
        '--api-base',
        base,
        '--api-key-env',
        'LOCAL_KEY',
        '-p',
        prompt,
      ]
    : [
        'node',
        '/opt/node_modules/@deepseek-ai/dsh/lib/bin.js',
        'headless',
        '--permission-mode',
        'workspace-write',
        '--approval-policy',
        'never',
        '--',
        prompt,
      ]
  const name = 'aicode-compare-' + randomUUID()
  const env = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    DOCKER_CONFIG: home,
    HOME: home,
    USERPROFILE: home,
    LOCALAPPDATA: home,
    TEMP: home,
    TMP: home,
  }
  const options = { env, cwd: home, windowsHide: true }
  const proxy = spawn(
    'docker',
    [
      'run',
      '-i',
      '--pull=never',
      '--name',
      name,
      '--network=none',
      '--cap-drop=ALL',
      '--security-opt=no-new-privileges',
      '--read-only',
      '--tmpfs',
      '/tmp:rw,noexec,nosuid,nodev,size=256m,mode=1777',
      '--pids-limit=96',
      '--memory=1024m',
      '--cpus=2',
      '--user=65533:65533',
      '--entrypoint=python',
      image,
      '-I',
      '-u',
      '-c',
      relay,
    ],
    { ...options, signal, stdio: ['pipe', 'pipe', 'ignore'] },
  )
  proxy.stdin.on('error', () => {})
  const ready = Promise.withResolvers<void>()
  const frames = createInterface({ input: proxy.stdout })
  async function forward(): Promise<never> {
    for await (const line of frames) {
      if (line === 'ready') {
        ready.resolve()
        continue
      }
      const response = await fetch(url + '/chat/completions', {
        method: 'POST',
        signal,
        redirect: 'error',
        body: line,
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
      })
      const stream = response.headers.get('content-type')?.includes('text/event-stream')
      proxy.stdin.write(JSON.stringify([response.status, stream, await response.text()]) + '\n')
    }
    throw Error('Reference relay stopped')
  }
  const closed = Promise.race([
    forward(),
    once(proxy, 'exit').then(() => {
      throw Error('Reference container stopped')
    }),
  ])
  try {
    await Promise.race([ready.promise, closed])
    const child = execute(
      'docker',
      [
        'exec',
        '-i',
        '--user=65534:65534',
        '--env',
        'LOCAL_KEY=local',
        '--env',
        'NARB_DISABLE_NATIVE_CACHE=1',
        name,
        'python',
        '-I',
        '-c',
        run,
      ],
      { ...options, signal, maxBuffer: 8 * 1024 * 1024 },
    )
    child.child.stdin
      ?.on('error', () => {})
      .end(JSON.stringify([paths, texts, command, freehand ? null : settings(model), !!opts.svg]))
    const { stdout } = await Promise.race([child, closed])
    const [exit, files] = JSON.parse(stdout)
    if (
      !Array.isArray(files) ||
      (opts.svg ? files.length > 1 : files.length !== paths.length) ||
      files.some((text) => typeof text !== 'string' || Buffer.byteLength(text) > 1048576)
    )
      return false
    if (opts.svg && files.length)
      await writeFile(join(root, 'result.svg'), files[0], { flag: 'wx' })
    for (const [i, path] of paths.entries())
      if (files[i] !== texts[i]) await writeFile(join(root, path), files[i])
    return exit === 0
  } catch {
    signal.throwIfAborted()
    throw Error('Reference execution or file validation failed: ' + which)
  } finally {
    frames.close()
    proxy.stdin.end()
    await execute('docker', ['container', 'rm', '--force', name], options)
  }
}
