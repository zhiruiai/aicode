import { utilities } from '../bench/compare/utilities.ts'
import { verifier } from './fixtures/exercise.ts'

const verify = verifier(utilities)

// Each intentionally broken alternative must still type-check on its own.
function mutation(name: string, solution: string, from: string, to: string) {
  const file = name + '.ts'
  verify(name, { [file]: solution }, { [file]: solution.replace(from, to) })
}

mutation(
  'deep-freeze',
  `export type DeepFreeze<T> = T extends (...args: never[]) => unknown ? T
  : T extends object ? { readonly [K in keyof T]: DeepFreeze<T[K]> } : T`,
  'DeepFreeze<T[K]>',
  'T[K]',
)

mutation(
  'tuple-zip',
  `export type Zip<A extends readonly unknown[], B extends readonly unknown[]> =
  A extends readonly [infer X, ...infer XS]
    ? B extends readonly [infer Y, ...infer YS] ? [[X,Y], ...Zip<XS,YS>] : []
    : []`,
  'A extends readonly [',
  'A extends [',
)

mutation(
  'split-fields',
  `export type SplitFields<S extends string> = string extends S ? string[]
  : S extends \`\${infer Field},\${infer Tail}\` ? [Field, ...SplitFields<Tail>] : [S]`,
  ': [S]',
  ": S extends '' ? [] : [S]",
)

mutation(
  'variant-omit',
  'export type VariantOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T,K> : never',
  'T extends unknown ? Omit<T,K> : never',
  'Omit<T,K>',
)

mutation(
  'type-kind',
  `export type TypeKind<T> = 0 extends (1 & T) ? 'any'
  : [T] extends [never] ? 'never'
  : unknown extends T ? 'unknown' : 'other'`,
  '[T] extends [never]',
  'T extends never',
)

mutation(
  'required-keys',
  `export type RequiredKeys<T extends object> = {
  [K in keyof T]-?: {} extends Pick<T,K> ? never : K
}[keyof T]`,
  '{} extends Pick<T,K>',
  'undefined extends T[K]',
)

mutation(
  'entry-record',
  `type Pair = readonly [PropertyKey, unknown]
export type EntryRecord<T extends readonly Pair[]> =
  T extends readonly [...infer Rest extends Pair[], infer Last extends Pair]
    ? Omit<EntryRecord<Rest>, Last[0]> & Record<Last[0], Last[1]>
    : {}`,
  'Omit<EntryRecord<Rest>, Last[0]>',
  'EntryRecord<Rest>',
)

mutation(
  'bounded-flatten',
  `type Spread<H, N extends number, D extends unknown[]> =
  [H] extends [never] ? [H] : [H] extends [readonly unknown[]] ? Level<H,N,[0,...D]> : [H]
type Level<T extends readonly unknown[], N extends number, D extends unknown[]> =
  D['length'] extends N ? [...T]
  : T extends readonly [infer Head, ...infer Rest]
    ? [...Spread<Head,N,D>, ...Level<Rest,N,D>]
    : []
export type Flatten<T extends readonly unknown[], N extends number = 1> = Level<T,N,[]>`,
  '...Level<Rest,N,D>',
  '...Level<Rest,N,[0,...D]>',
)

mutation(
  'safe-lookup',
  `export type Lookup<T, Path extends readonly PropertyKey[]> =
  Path extends readonly [infer K, ...infer Rest extends PropertyKey[]]
    ? T extends unknown ? K extends keyof T ? Lookup<T[K], Rest> : undefined : never
    : T`,
  ': undefined : never',
  ': never : never',
)

mutation(
  'replace-all',
  `export type ReplaceAll<S extends string, From extends string, To extends string> =
  From extends '' ? S : string extends S ? string
  : S extends \`\${infer L}\${From}\${infer R}\` ? \`\${L}\${To}\${ReplaceAll<R,From,To>}\` : S`,
  'ReplaceAll<R,From,To>',
  'R',
)
