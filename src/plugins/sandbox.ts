import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempDisposableSync, realpathSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, isAbsolute, join, relative, sep } from 'node:path'

// Never let Win32's executable search or a project-local PATH entry choose the Docker CLI.
function executable(root: string, path = '') {
  function outside(file: string) {
    const rel = relative(root, file)
    return isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)
  }
  for (const dir of path.split(delimiter)) {
    if (!isAbsolute(dir) || !outside(dir)) continue
    try {
      if (!outside(realpathSync.native(dir))) continue
      const file = realpathSync.native(
        join(dir, process.platform === 'win32' ? 'docker.exe' : 'docker'),
      )
      if (!outside(file)) continue
      const stat = statSync(file)
      if (stat.isFile() && stat.nlink === 1) return file
    } catch {
      // Inaccessible and stale PATH entries are common.
    }
  }
  throw new Error('Docker CLI required on PATH outside the workspace')
}

const reference =
  /^(?:[a-z0-9][a-z0-9.-]*:[0-9]{1,5}\/)?[a-z0-9]+(?:[._/-][a-z0-9]+)*(?::\w[\w.-]{0,127})?(?:@sha256:[a-f0-9]{64})?$/

export function dockerSandbox(directory: string, image: string) {
  if (typeof image !== 'string' || image.length > 512 || !reference.test(image))
    throw new Error('Invalid Docker image reference')
  const root = realpathSync.native(directory)
  if (dirname(root) === root || /[,"\r\n]/.test(root))
    throw new Error('Unsupported Docker workspace path')
  return (program: string, args: string[], env: NodeJS.ProcessEnv) => {
    if (realpathSync.native(root) !== root) throw new Error('Docker workspace changed')
    const file = executable(root, env.PATH)
    const cwd = dirname(file)
    const name = 'aicode-' + randomUUID()
    // Ignore per-user proxy credentials, CLI plugins and remote Docker contexts.
    const config = mkdtempDisposableSync(join(tmpdir(), 'aicode-docker-'))
    env.DOCKER_CONFIG = config.path
    env.PATH = cwd
    return {
      file,
      cwd,
      args: [
        'run',
        '--rm',
        '--pull=never',
        '--name=' + name,
        '--network=none',
        '--read-only',
        '--cap-drop=ALL',
        '--security-opt=no-new-privileges=true',
        '--pids-limit=128',
        '--memory=512m',
        '--memory-swap=512m',
        '--cpus=1',
        '--log-driver=none',
        `--user=${process.getuid?.() || 65534}:${process.getgid?.() || 65534}`,
        '--tmpfs=/tmp:rw,noexec,nosuid,nodev,size=128m,mode=1777',
        '--env=HOME=/tmp',
        '--env=CI=true',
        `--mount=type=bind,source=${root},target=/workspace,readonly,bind-recursive=disabled`,
        '--workdir=/workspace',
        '--entrypoint=' + program,
        image,
        ...args,
      ],
      [Symbol.dispose]: () => config.remove(),
      cleanup: () =>
        new Promise<void>((resolve) => {
          execFile(
            file,
            ['rm', '--force', '--volumes', name],
            { cwd, env, windowsHide: true, timeout: 5000 },
            () => resolve(),
          )
        }),
    }
  }
}
