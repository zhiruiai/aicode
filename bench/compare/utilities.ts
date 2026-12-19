import type { Task } from '../eval/cases.ts'

// The workspace contains only the faulty alias. Its consumer is compiled separately.
function utility(
  name: string,
  alias: string,
  initial: string,
  requirement: string,
  assertions: string,
): Task {
  const file = name + '.ts'
  return {
    name,
    prompt: `Fix the exported ${alias} type in ${file}. ${requirement}`,
    files: { [file]: `export type ${alias}${initial}\n` },
    examples: '',
    assertions: `import type {${alias}} from './${name}'\n${assertions}`,
  }
}

export const utilities: Task[] = [
  utility(
    'deep-freeze',
    'DeepFreeze',
    '<T> = Readonly<T>',
    'Recursively make plain objects, arrays and tuples readonly. Preserve optional fields, tuple positions, literal types and unions. Leave primitives and callable objects (including their properties) unchanged.',
    `type Config = { steps?: [{ labels: string[] }, 1]; user: null | { id: 42 } }
type Frozen = {
  readonly steps?: readonly [{ readonly labels: readonly string[] }, 1]
  readonly user: null | { readonly id: 42 }
}
type Tree = Check<Equal<DeepFreeze<Config>, Frozen>>
type Handler = { (n:number): string; calls: number }
type FunctionLeaf = Check<Equal<DeepFreeze<{run:Handler}>, {readonly run:Handler}>>
type Existing = Check<Equal<DeepFreeze<readonly [{a:false}]>, readonly [{readonly a:false}]>>
type Primitive = Check<Equal<DeepFreeze<undefined | 7>, undefined | 7>>`,
  ),
  utility(
    'tuple-zip',
    'Zip',
    '<A extends readonly unknown[], B extends readonly unknown[]> = [A[number], B[number]][]',
    'Zip two finite tuples of required elements into a mutable tuple of mutable pairs. Stop at the shorter tuple. Accept mutable and readonly tuples, reject non-array type arguments and keep union and never elements intact.',
    `type Left = Check<Equal<Zip<readonly [1, 2, 3], ['a','b']>, [[1,'a'],[2,'b']]>>
type Right = Check<Equal<Zip<[true], readonly [0, 1]>, [[true,0]]>>
type Empty = Check<Equal<Zip<[],readonly [1]>, []>>
type Values = Check<Equal<Zip<[never, 1 | 2], [null, boolean]>, [[never,null],[1 | 2,boolean]]>>
// @ts-expect-error both inputs must be arrays
type InvalidLeft = Zip<1, []>
// @ts-expect-error both inputs must be arrays
type InvalidRight = Zip<[], 'a'>`,
  ),
  utility(
    'split-fields',
    'SplitFields',
    '<S extends string> = string[]',
    'Split a string literal at every comma into a mutable tuple. Preserve all empty fields, including a single empty field for an empty input. Do not trim whitespace. Distribute across literal unions, return string[] for broad string and reject non-string type arguments.',
    `type Fields = Check<Equal<SplitFields<',a,, b,'>, ['', 'a', '', ' b', '']>>
type Empty = Check<Equal<SplitFields<''>, ['']>>
type Choices = Check<Equal<SplitFields<'a,b' | 'x'>, ['a','b'] | ['x']>>
type Dynamic = Check<Equal<SplitFields<string>, string[]>>
type Impossible = Check<Equal<SplitFields<never>, never>>
// @ts-expect-error numeric input
type Invalid = SplitFields<17>`,
  ),
  utility(
    'variant-omit',
    'VariantOmit',
    '<T, K extends PropertyKey> = Omit<T, K>',
    'Remove K independently from every member of an object union. Accept any PropertyKey or union thereof, even absent keys. Retain all other properties and modifiers, including variant-specific fields. Reject invalid keys.',
    `declare const secret: unique symbol
type Note = { kind:'note'; readonly text:string; 1:true; [secret]:symbol }
type Task = { kind:'task'; owner?:number; 1:false; token:string }
type Public = VariantOmit<Note | Task, 1 | typeof secret | 'token' | 'absent'>
type Both = Check<Equal<Public, {kind:'note'; readonly text:string} | {kind:'task'; owner?:number}>>
type Identity = Check<Equal<VariantOmit<Note | Task, never>, Note | Task>>
type NoVariants = Check<Equal<VariantOmit<never, 'id'>, never>>
// @ts-expect-error boolean keys must be rejected
type Invalid = VariantOmit<Task, false>`,
  ),
  utility(
    'type-kind',
    'TypeKind',
    "<T> = T extends never ? 'never' : unknown extends T ? 'unknown' : 'other'",
    "Classify the type as a whole. Return exactly 'any' for any, 'never' for never, 'unknown' for unknown and 'other' for all remaining types, including ordinary unions.",
    `type Unsafe = Check<Equal<TypeKind<any>, 'any'>>
type Unreachable = Check<Equal<TypeKind<never>, 'never'>>
type Top = Check<Equal<TypeKind<unknown>, 'unknown'>>
type Loose = Check<Equal<TypeKind<{}>, 'other'>>
type Mixed = Check<Equal<TypeKind<null | 'x' | 0>, 'other'>>
type Nested = Check<Equal<TypeKind<{value:any}>, 'other'>>
type VoidKind = Check<Equal<TypeKind<void>, 'other'>>`,
  ),
  utility(
    'required-keys',
    'RequiredKeys',
    '<T extends object> = keyof T',
    'For an object with named fields, return precisely the union of keys whose presence is required. Include required fields typed with undefined, never or any. Handle readonly, numeric and unique symbol keys. Reject primitive type arguments.',
    `declare const tag: unique symbol
interface Fields {
  readonly title:string; note?:string; [tag]:any; 4:undefined
  readonly flag?:boolean; impossible:never; value:number | undefined
}
type Named = Check<Equal<RequiredKeys<Fields>, 'title' | typeof tag | 4 | 'impossible' | 'value'>>
type Optional = Check<Equal<RequiredKeys<{a?:1; b?:never}>, never>>
type Empty = Check<Equal<RequiredKeys<{}>, never>>
// @ts-expect-error only objects
type Invalid = RequiredKeys<'abc'>`,
  ),
  utility(
    'entry-record',
    'EntryRecord',
    '<T extends readonly (readonly [PropertyKey, unknown])[]> = Record<T[number][0], T[number][1]>',
    'Convert a finite tuple of [key, value] pairs to a mutable object with required properties. Each key is a single string or number literal or unique symbol. Last pair wins on duplicate keys. Accept mutable and readonly tuples at both levels. Empty input gives {}. Reject malformed pairs and invalid keys.',
    `type Fields<T> = {[K in keyof T]: T[K]}
declare const tag: unique symbol
type Data = EntryRecord<readonly [readonly ['x',0], [2,true], [typeof tag, null], ['x', 'end']]>
type Keys = Check<Equal<Fields<Data>, {x:'end'; 2:true; [tag]:null}>>
type Repeated = Check<Equal<Fields<EntryRecord<[['x',1],['x',2],['x',3]]>>, {x:3}>>
type Empty = Check<Equal<EntryRecord<[]>, {}>>
// @ts-expect-error invalid key
type Invalid = EntryRecord<[[false,1]]>
// @ts-expect-error pair must have exactly two items
type Extra = EntryRecord<[['x',2,3]]>
// @ts-expect-error missing value
type Short = EntryRecord<[['x']]>`,
  ),
  utility(
    'bounded-flatten',
    'Flatten',
    '<T extends readonly unknown[], N extends number = 1> = [...T]',
    'Flatten finite tuples of required elements by N levels (a nonnegative integer literal, default 1). Each branch has the same depth budget. Inputs may be readonly at any level. Return a mutable outer tuple, preserving unflattened elements exactly, including never and scalar unions. N=0 makes a mutable shallow copy. Reject non-array inputs and non-numeric depths.',
    `type Tree = readonly [1, readonly [2, readonly [3]], [], [[4]], 5]
type Default = Check<Equal<Flatten<Tree>, [1,2,readonly [3],[4],5]>>
type Zero = Check<Equal<Flatten<Tree,0>, [1,readonly [2,readonly [3]],[],[[4]],5]>>
type Deep = Check<Equal<Flatten<Tree,2>, [1,2,3,4,5]>>
type Surplus = Check<Equal<Flatten<[[1],[],[2,3]],5>, [1,2,3]>>
type Empty = Check<Equal<Flatten<readonly []>, []>>
type Scalars = Check<Equal<Flatten<[[never], boolean, [1 | 2]]>, [never,boolean,1 | 2]>>
// @ts-expect-error invalid tuple
type Invalid = Flatten<42>
// @ts-expect-error numeric depth only
type Depth = Flatten<[1], '1'>`,
  ),
  utility(
    'safe-lookup',
    'Lookup',
    '<T, Path extends readonly PropertyKey[]> = Path extends readonly [] ? T : unknown',
    'Follow a finite mutable or readonly tuple of property keys through objects. At each step distribute over possible input shapes. Nullish receivers and missing keys contribute undefined. An empty path returns the current value unchanged. Support numeric and unique symbol keys. Reject paths containing invalid keys.',
    `declare const id: unique symbol
type Row = { user?: { 3: { [id]: 'a' | 'b' } } | null }
type Optional = Check<Equal<Lookup<Row, readonly ['user',3,typeof id]>, 'a' | 'b' | undefined>>
type Choices = Check<Equal<Lookup<{p:1} | {q:2}, ['p']>, 1 | undefined>>
type Exact = Check<Equal<Lookup<{a:{b:null}}, ['a','b']>, null>>
type Missing = Check<Equal<Lookup<Row, ['user','missing']>, undefined>>
type Empty = Check<Equal<Lookup<Row | null, []>, Row | null>>
// @ts-expect-error path keys must be property keys
type Invalid = Lookup<Row, ['user', false]>`,
  ),
  utility(
    'replace-all',
    'ReplaceAll',
    '<S extends string, From extends string, To extends string> = S',
    'Replace every non-overlapping occurrence of literal From with literal To in a string S, left to right. Never rescan inserted text. An empty From leaves S unchanged. Distribute over unions of S. Return string for broad string input. Constrain all three arguments to strings.',
    `type Overlap = Check<Equal<ReplaceAll<'aaaaa','aa','x'>, 'xxa'>>
type Growth = Check<Equal<ReplaceAll<'abac','a','aa'>, 'aabaac'>>
type Delete = Check<Equal<ReplaceAll<'-a--b-','-',''>, 'ab'>>
type Empty = Check<Equal<ReplaceAll<'aaa','','z'>, 'aaa'>>
type Choices = Check<Equal<ReplaceAll<'x.z' | 'xy' | '', 'x','!'>, '!.z' | '!y' | ''>>
type Dynamic = Check<Equal<ReplaceAll<string,'x','y'>, string>>
// @ts-expect-error invalid input
type BadInput = ReplaceAll<0, 'a', 'b'>
// @ts-expect-error invalid search
type BadFrom = ReplaceAll<'ab', 1, 'b'>
// @ts-expect-error invalid replacement
type BadTo = ReplaceAll<'ab', 'a', 2>`,
  ),
]
