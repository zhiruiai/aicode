import { createHash } from 'node:crypto'
import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { original, type Task } from '../eval/cases.ts'
import { grade } from '../eval/grade.ts'

// Public declaration tree of type-fest@0.21.3 (MIT OR CC0-1.0).
// Only these 35 files enter the disposable exercise, never other files under root.
const digest = '7d14bc7fc7babf7dfc195de205f4d46328f3befa434bf565f842e518d84caf98'
export const publicTasks = ['fest-optional', 'fest-exclusive'] as const
const optional = `import type {SetOptional} from './index'
import type {SetOptional as Direct} from './source/set-optional'
type A = {readonly id:number; name:string; note?:boolean; enabled:boolean}
type Foo=SetOptional<A,'name'|'id'>
type X=Check<Equal<Foo,{readonly id?:number;name?:string;note?:boolean;enabled:boolean}>>
type Y=Check<Equal<Direct<A,never>,A>>
type Z=Check<Equal<Direct<A,keyof A>,Partial<A>>>
// @ts-expect-error Only real keys
type Bad = SetOptional<A,'nope'>
`
const exclusive = `import type {RequireExactlyOne} from './index'
import type {RequireExactlyOne as Direct} from './source/require-exactly-one'
type Job={readonly id:string;email?:string;phone:string; option?:boolean}
type J=RequireExactlyOne<Job,'email'|'phone'>
const a:J={id:'a',email:'e'}
const b:J={id:'a',phone:'x',option:true}
// @ts-expect-error must prohibit both
const bad:J={id:'a',email:'e',phone:'t'}
// @ts-expect-error must require one
const none:J={id:'a'}
// @ts-expect-error id still required
const noId:J={email:'z'}
// @ts-expect-error readonly retained
a.id='changed'
type E=Direct<{x:number;y?:string}>
const only:E={y:'ok'}
// @ts-expect-error defaults to all keys
const both:E={x:1,y:'x'}
// @ts-expect-error key restriction
type Invalid=Direct<Job,'missing'>
`
export async function corpus(root: string) {
  const source = (await readdir(join(root, 'source'))).filter((x) => x.endsWith('.d.ts'))
  const paths = ['base.d.ts', 'index.d.ts', ...source.map((s) => 'source/' + s)].sort()
  if (paths.length !== 35) throw Error('Expected type-fest@0.21.3')
  const tree: Record<string, string> = {}
  for (const path of paths) tree[path] = await readFile(join(root, path), 'utf8')
  if (createHash('sha256').update(JSON.stringify(tree)).digest('hex') !== digest)
    throw Error('Unrecognized declaration tree')
  const first = 'source/set-optional.d.ts'
  const second = 'source/require-exactly-one.d.ts'
  const jobs: Task[] = [
    {
      name: publicTasks[0],
      prompt:
        'Fix SetOptional in source/set-optional.d.ts. Make only the selected keys optional and preserve all other properties and readonly modifiers. Reject unknown keys. Keep the existing signature and public imports. Change only this file.',
      files: {
        ...tree,
        [first]: tree[first]!.replace(
          'Partial<Pick<BaseType, Keys>>',
          'Required<Pick<BaseType, Keys>>',
        ),
      },
      unchanged: paths.filter((p) => p !== first),
      examples: '',
      assertions: optional,
    },
    {
      name: publicTasks[1],
      prompt:
        'Repair RequireExactlyOne in source/require-exactly-one.d.ts and restore its public export via base.d.ts. Require exactly one chosen key and forbid the other chosen keys. The default selection is all keys. Preserve modifiers on remaining properties. Keep all unrelated exports. Change only those two files.',
      files: {
        ...tree,
        [second]: tree[second]!.replace(
          'Partial<Record<Exclude<KeysType, Key>, never>>',
          'Partial<Pick<ObjectType, Exclude<KeysType, Key>>>',
        ),
        'base.d.ts': tree['base.d.ts']!.replace(
          "export {RequireExactlyOne} from './source/require-exactly-one';\n",
          '',
        ),
      },
      unchanged: paths.filter((p) => p !== second && p !== 'base.d.ts'),
      examples: '',
      assertions:
        exclusive +
        '\n' +
        tree['base.d.ts']!.split('\n')
          .flatMap((line) => {
            const key = /^export \{(\w+)\}/.exec(line)?.[1]
            return key ? ['import type {' + key + ' as Check_' + key + "} from './index'"] : []
          })
          .join('\n'),
    },
  ]
  for (const job of jobs) {
    const failure = await grade({ ...job, files: tree }, root)
    if (failure) throw Error('Upstream must pass ' + job.name + ': ' + failure)
  }
  return [...original, ...jobs]
}
