import { spawn } from 'node:child_process'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { maxOutput, svgName, type ReferenceOptions } from './options.ts'

// Only this explicitly loaded extension knows the temporary loopback token.
// If Pi cannot load the guard, all model requests fail before dispatch.
export async function pi({
  root,
  home,
  prompt,
  url,
  token,
  model,
  signal,
  paths,
  svg = false,
}: ReferenceOptions) {
  const cli = process.env.COMPARE_PI
  if (!cli) throw Error('Set COMPARE_PI to the installed Pi CLI JavaScript entry')
  const guard = join(home, 'guard.mjs')
  await writeFile(
    guard,
    `
    import {resolve,dirname,basename} from 'node:path'
    export default function guard(pi){
      const files=new Set(${JSON.stringify(paths)}.map(p=>resolve(p)))
      const dirs=new Set([...files].map(p=>dirname(p)))
      pi.on('tool_call',event=>{
        const path=resolve(event.input.path??'.')
        if (${svg}) {
          if (event.toolName==='ls'&&path===resolve('.'))return
          if (['read','edit','write'].includes(event.toolName)&&dirname(path)===resolve('.')&&${svgName}.test(basename(path)))return
        }
        if(event.toolName==='ls'&&dirs.has(path))return
        if(['read','edit','write'].includes(event.toolName)&&files.has(path))return
        return {block:true,reason:'Only fixture files are permitted'}
      })
      pi.on('before_provider_headers',event=>{event.headers.authorization=${JSON.stringify('Bearer ' + token)}})
    }
  `,
  )
  await writeFile(
    join(home, 'models.json'),
    JSON.stringify({
      providers: {
        benchmark: {
          baseUrl: url,
          api: 'openai-completions',
          apiKey: 'guard-required',
          models: [
            {
              id: model,
              contextWindow: 32000,
              maxTokens: maxOutput,
              compat: { supportsDeveloperRole: false, supportsUsageInStreaming: true },
            },
          ],
        },
      },
    }),
  )
  const child = spawn(
    process.execPath,
    [
      cli,
      '--print',
      '--no-session',
      '--no-approve',
      '--no-mcp',
      '--no-skills',
      '--no-context-files',
      '--no-extensions',
      '--no-prompt-templates',
      '--no-themes',
      '--extension',
      guard,
      '--provider',
      'benchmark',
      '--model',
      model,
      '--tools',
      'read,edit,write,ls',
      prompt,
    ],
    {
      cwd: root,
      signal,
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'pipe'],
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        HOME: home,
        USERPROFILE: home,
        TEMP: home,
        TMP: home,
        APPDATA: home,
        LOCALAPPDATA: home,
        PI_CODING_AGENT_DIR: home,
        PI_OFFLINE: '1',
        NO_COLOR: '1',
      },
    },
  )
  child.stderr.resume()
  // An abort emits error before close. Wait for the writer to exit before
  // inspecting or disposing its workspace.
  const status = await new Promise<number | null>((resolve, reject) => {
    child.once('error', (error) => {
      if (!signal.aborted) reject(error)
    })
    child.once('close', resolve)
  })
  return status === 0
}
