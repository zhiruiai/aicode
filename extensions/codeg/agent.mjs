import { isAbsolute } from 'node:path'
import { pathToFileURL } from 'node:url'

// Resolve only the user's installation. Never load code from the active workspace.
const cli = process.env.AICODE_CLI
if (!cli || !isAbsolute(cli))
  throw Error('Set AICODE_CLI to the absolute path of AICode dist/cli.js')

process.argv[1] = cli
await import(pathToFileURL(cli).href)
