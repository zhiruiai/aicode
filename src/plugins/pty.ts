import { readFileSync, realpathSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { isAbsolute, join, relative, sep } from 'node:path'

// Only the small subset of node-pty needed by the job manager.
export interface TerminalProcess {
  readonly pid: number
  onData(listener: (data: string) => void): void
  onExit(listener: (event: { exitCode: number; signal?: number }) => void): void
  write(data: string): void
  kill(signal?: string): void
}

type Spawn = (
  file: string,
  args: string[],
  options: {
    cwd: string
    env: NodeJS.ProcessEnv
    cols: number
    rows: number
    name: string
  },
) => TerminalProcess

// Never resolve a native module by bare name from the project's dependency tree.
export function terminalDriver(root: string, directory: string) {
  if (!isAbsolute(directory)) throw Error('--pty requires an absolute node-pty directory')
  const dir = realpathSync.native(directory)
  const path = relative(realpathSync.native(root), dir)
  if (!isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep))
    throw Error('Install node-pty outside the workspace')
  const entry = join(dir, 'lib', 'index.js')
  if (
    JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).name !== 'node-pty' ||
    relative(entry, realpathSync.native(entry)) ||
    statSync(entry).nlink !== 1
  )
    throw Error('Expected a trusted node-pty package with an unlinked entry')
  const { spawn }: { spawn: Spawn } = createRequire(import.meta.url)(entry)
  if (typeof spawn !== 'function') throw Error('Invalid node-pty driver')
  return (file: string, args: string[], env: NodeJS.ProcessEnv) => {
    delete env.CI
    return spawn(file, args, { cwd: root, env, cols: 100, rows: 30, name: 'xterm' })
  }
}
