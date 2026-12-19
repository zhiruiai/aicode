import { readdir, readFile, writeFile, unlink, lstat, chmod, copyFile } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { URL, fileURLToPath } from 'node:url'

const output = fileURLToPath(new URL('../dist', import.meta.url))
if ((await lstat(output)).isSymbolicLink()) throw Error('Refusing linked output folder')
const source = new Set(await readdir(new URL('../src/', import.meta.url), { recursive: true }))
for (const entry of await readdir(output, { recursive: true, withFileTypes: true })) {
  if (entry.isSymbolicLink()) throw Error('Refusing linked build output')
  if (!entry.isFile()) continue
  const file = join(entry.parentPath, entry.name)
  const name = relative(output, file)
  if (!/\.(js(\.map)?|d\.ts)$/.test(name)) continue
  // Keep npm pack free of obsolete compiler output after deleting or moving a module.
  if (name.endsWith('.map') || !source.has(name.replace(/\.(js|d\.ts)$/, '.ts'))) {
    await unlink(file)
  } else if (name.endsWith('.d.ts')) {
    const content = await readFile(file, 'utf8')
    // tsc rewrites runtime paths, but declaration specifiers still point to .ts.
    const fixed = content.replace(/(['"]\.\.?\/[^'"]+)\.ts(['"])/g, '$1.js$2')
    if (content !== fixed) await writeFile(file, fixed)
  }
}
// The browser module comes from tsc. Only the two static assets need copying.
const web = join(output, 'plugins', 'web')
for (const name of ['index.html', 'style.css']) {
  const asset = new URL('../src/plugins/web/' + name, import.meta.url)
  if (!(await lstat(asset)).isFile()) throw Error('Expected a regular Web asset: ' + name)
  await copyFile(asset, join(web, name))
}
await chmod(join(output, 'cli.js'), 0o755)
