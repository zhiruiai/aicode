import { spawn } from 'node:child_process'
import { accessSync, mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../', import.meta.url))
const cli = join(root, 'dist', 'cli.js')
export const exe = join(root, 'release', 'acpira-win', 'Acpira.exe')

// Acpira starts each agent in the selected project. Keep the CLI path independent of that project.
export const agent = {
  name: 'AICode',
  command: process.execPath,
  env: {
    AICODE_PROVIDER: 'custom',
    AICODE_BASE_URL: 'http://127.0.0.1:11434/v1',
    AICODE_MODEL: 'qwen3:4b-instruct',
    AICODE_API_KEY: '',
  },
  args: [
    cli, '--acp', '--acp-history', '--acp-grants', '--acp-models', '--acp-ignore-mcp',
    '--write', '--team', '--tasks', '--snapshots', '--check-code', '--no-rsi',
  ],
  subagents: true,
  terminalAuth: false,
}

export function profile(directory) {
  const home = join(directory, 'engine')
  mkdirSync(home, { recursive: true })
  // The engine owns both files after first launch. Never overwrite live settings or agent edits.
  for (const [file, value] of Object.entries({
    agents: { aicode: agent },
    settings: {
      language: 'zh-CN',
      defaultAgent: 'aicode',
      agentOrder: ['aicode'],
      // Respect inherited network settings. A listening local port need not be a working proxy.
      proxy: 'off',
      'appearance.motion': 'none',
      'appearance.beam': 'none',
      'appearance.send': 'icon',
      planAutoApprove: [],
      autoTitle: false,
      autoCompact: false,
    },
  })) {
    try {
      writeFileSync(join(home, file + '.json'), JSON.stringify(value, null, 2), { flag: 'wx' })
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
    }
  }
  return {
    ACPIRA_HOME: home,
    ACPIRA_DESKTOP_USER_DATA: join(directory, 'webview'),
    ACPIRA_ENGINE: 'stdio',
    ACPIRA_CATALOG_REFRESH: '0',
  }
}

if (import.meta.main) {
  accessSync(cli)
  accessSync(exe)
  const dir = resolve(process.env.LOCALAPPDATA, 'AICode', 'Acpira')
  const env = { ...process.env }
  for (const key of Object.keys(env)) {
    if (/^(ACPIRA_|AICODE_|LLM_|OPENAI_|ANTHROPIC_|DEEPSEEK_|OPENROUTER_)/i.test(key)) delete env[key]
  }
  const session = process.argv[2]
  if (session && !/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(session)) {
    throw Error('Expected an Acpira session UUID')
  }
  const app = spawn(exe, session ? [`acpira://session/${session}`] : [], {
    cwd: dir,
    env: { ...env, ...profile(dir) },
    stdio: 'ignore',
    detached: true,
  })
  app.once('spawn', () => console.log(`Acpira PID ${app.pid}`))
  app.unref()
}
