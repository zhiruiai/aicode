import { resolve } from 'node:path'
import type { Context } from 'cordis'
import type { Message, ToolCall, ToolContext } from '../../contracts.ts'
import { clip, estimate, pageEnd, toolArgs } from '../../shared.ts'
import { outputReference } from '../context.ts'
import {
  checkedWrites,
  confirmGroup,
  confirmVersion,
  previews,
  replayCalls,
  replayGroups,
  savedWrites,
  writtenRevisions,
} from '../context-reads.ts'
import { pagedRead, maxToolOutput, type Outcome } from '../tools.ts'
import { identity, type Snapshot } from './files.ts'
import { numberedLines } from './scan.ts'
import { maxReadLines } from './schema.ts'

function capture(call: ToolCall) {
  const { arguments: raw, name, id } = call
  return {
    call,
    name,
    id,
    matches: (other?: ToolCall) =>
      other === call && call.arguments === raw && call.name === name && call.id === id,
  }
}
type Source = ReturnType<typeof capture>
type Reads = WeakMap<ToolCall, { source: Source; output: string }>
type Location = [index: number, offset: number]
type Original = { at: Location; source: Source; ordinal: number }
interface Evidence {
  file: string
  version: string
  identity: string
  output: string
  initial?: boolean
  submitted?: string
  source?: Source
  visible?: () => boolean
}

const publications = new WeakMap<Outcome, { call: ToolCall; evidence: Evidence }>()
const includesReceipt = (text: string, output: string) =>
  text === output || (text.startsWith(output) && text[output.length] === '\n')

// The model retains the group, not the expanded calls. Bind only the exact
// submitted members and complete receipts, never a reused ID or a partial write.
export function bindGroup(parent: ToolCall, calls: ToolCall[]) {
  const source = capture(parent)
  const members = calls.map(capture)
  replayGroups.set(parent, (receipt, parts) => {
    if (!source.matches(parent) || parts.length !== members.length) return
    for (const [i, part] of parts.entries()) {
      const publication = publications.get(part)
      if (!publication || !members[i]!.matches(publication.call)) continue
      const { evidence } = publication
      if (!includesReceipt(part.content, evidence.output)) continue
      evidence.source = source
      evidence.output = receipt.content
    }
  })
}

// On Windows a different spelling can revoke evidence, never grant it.
const key = (file: string) => (process.platform === 'win32' ? file.toLowerCase() : file)

// Check the actual pair when the next tool asks for a version. Other context
// listeners may have redacted or replaced either message in the meantime.
function receipt(messages: readonly Message[], index: number, offset: number, source: Source) {
  const assistant = messages[index]
  const result = messages[index + offset + 1]
  if (assistant?.role !== 'assistant' || result?.role !== 'tool') return
  if (result.id !== source.id || !source.matches(assistant.calls[offset])) return
  return result.content
}

function visible(
  messages: readonly Message[],
  index: number,
  offset: number,
  evidence: Evidence,
  originals: ReadonlyMap<string, Original>,
) {
  const { source, output } = evidence
  if (!source) return false
  const text = receipt(messages, index, offset, source)
  if (text === undefined) return false
  // Appended diagnostics are allowed only after the entire body or receipt.
  if (includesReceipt(text, output)) return true
  if (source.name !== 'read') return false
  // A reference by itself proves nothing. Require the earlier, successful
  // read's actual call and exact uncompressed bytes in this same window.
  const owner = originals.get(output)
  if (
    !owner ||
    owner.at[0] + owner.at[1] >= index + offset ||
    receipt(messages, ...owner.at, owner.source) !== output
  )
    return false
  const ref = outputReference(owner.source.id, owner.ordinal)
  return text === ref || text.startsWith(ref + '\n[Harness: ')
}

// A full read carries the body in the result. A create or whole rewrite
// carries it in the arguments. Bind the actual successful transaction once:
// providers can reuse IDs and even publish the same content more than once.
export function visibleVersions(ctx: Context, root: string) {
  const groups = new WeakMap<Outcome, { proofs: Evidence[]; content: string }>()
  // null retains only the stale verdict, without the old file or message window.
  const tasks = new WeakMap<AbortSignal, { versions: Map<string, Evidence | null>; reads: Reads }>()
  function state(signal: AbortSignal) {
    let task = tasks.get(signal)
    if (!task) {
      task = { versions: new Map(), reads: new WeakMap() }
      tasks.set(signal, task)
    }
    return task
  }
  function invalidate(signal: AbortSignal, file: string) {
    tasks.get(signal)?.versions.delete(key(file))
  }
  ctx.on('code/renamed', (paths, signal) => {
    for (const path of paths) invalidate(signal, resolve(root, path))
  })
  ctx.on('tool/end', (call, result, signal) => {
    const group = groups.get(result)
    if (
      group &&
      signal &&
      call.name === 'search' &&
      result.ok &&
      result.access === 'read' &&
      !result.transformed &&
      group.content === result.content
    ) {
      const source = capture(call)
      const { versions } = state(signal)
      for (const proof of group.proofs)
        versions.set(key(proof.file), { ...proof, source, output: result.content })
      return
    }
    const pending = signal && tasks.get(signal)
    if (
      !pending?.versions.size ||
      !result.ok ||
      result.transformed ||
      !['read', 'write', 'edit'].includes(call.name)
    )
      return
    const args = toolArgs(call)
    if (typeof args?.path !== 'string') return
    const file = resolve(root, args.path.replaceAll('\\', '/'))
    const evidence = pending.versions.get(key(file))
    if (evidence?.file !== file || result.content !== evidence.output) return
    if (call.name === 'edit' && (args.new === undefined || args.new !== evidence.submitted)) return
    if (call.name === 'write' && args.content !== evidence.submitted) return
    if (call.name === 'edit' && args.whole === true) publications.set(result, { call, evidence })
    if (call.name === 'edit' && args.old !== undefined) {
      // Bind the visible revision to the compact call, leaving the audit record intact.
      const original = capture(call)
      const compact = {
        ...call,
        arguments: JSON.stringify({ ...args, whole: true, old: undefined }),
      }
      // A literal replacement can cover the full file. Compact its replay only;
      // it still grants no implicit version for a subsequent whole-file edit.
      if (args.whole !== true) {
        pending.versions.delete(key(file))
        if (compact.arguments.length >= call.arguments.length) return
      }
      replayCalls.set(result, (c) => (original.matches(c) ? compact : c))
      call = compact
    }
    evidence.source = capture(call)
    if (call.name === 'read') {
      publications.set(result, { call, evidence })
      pending.reads.set(call, { source: evidence.source, output: evidence.output })
      confirmVersion(result, file, evidence.version)
    } else if (call.name === 'write' && evidence.submitted) {
      writtenRevisions.set(result, { file, version: evidence.version })
      const bytes = Buffer.byteLength(evidence.submitted)
      if (bytes > 4096 && signal) {
        // Only the original call proves visibility of the full file. An abbreviated
        // replay can still use the returned version, never an implicit whole edit.
        const { source, output, submitted } = evidence
        const path = args.path
        replayCalls.set(result, (c, budget) => {
          const checked = checkedWrites.get(result)
          const verified = checked?.before === output && checked.content === result.content
          const reviewed = previews.get(result)?.content === result.content
          if (
            budget === undefined ||
            !source.matches(c) ||
            result.transformed ||
            !ctx.tools.has('read') ||
            ctx.bail('agent/block', signal) ||
            (!reviewed && !verified && result.content !== output)
          )
            return c
          let replay = c
          if ((!reviewed || verified) && estimate(c) > budget) {
            const tail = Math.min(4096, Math.floor(submitted.length / 2))
            const start = pageEnd(submitted, 0, submitted.length - tail)
            const content = `[Saved ${bytes} bytes, prefix omitted]\n${submitted.slice(start)}`
            replay = { ...c, arguments: JSON.stringify({ path, content }) }
          }
          savedWrites.set(replay, {
            path,
            file,
            version: evidence.version,
            raw: replay.arguments,
            receipt: result.content,
          })
          return replay
        })
      }
    } else if (
      call.name === 'edit' &&
      evidence.submitted !== undefined &&
      evidence.submitted.length <= maxToolOutput
    ) {
      const { source, submitted } = evidence
      confirmVersion(result, file, evidence.version, {
        intact: (messages, offset) => receipt(messages, 0, offset, source) !== undefined,
        numberedRows: () => numberedLines(submitted, maxReadLines).rows,
      })
    }
    delete evidence.submitted
  })
  // Only a complete, unmodified native receipt may trigger a first-look check.
  ctx.on('tools/complete', async (results, signal) => {
    if (results.some((r) => r.access === 'write')) return
    for (const result of results) {
      const published = publications.get(result)
      if (!published || published.call.name !== 'read') continue
      const { call, evidence } = published
      const intact = () =>
        evidence.source?.matches(call) &&
        result.id === call.id &&
        result.ok &&
        result.access === 'read' &&
        !result.transformed &&
        result.content === evidence.output
      if (!intact()) continue
      const path = toolArgs(call)?.path
      if (typeof path !== 'string') continue
      const inspect = ctx.bail('workspace/preflight', path, signal)
      if (!inspect) continue
      const note = await inspect(root, evidence.version, evidence.identity)
      if (note && intact()) {
        result.content += '\n' + note
        confirmVersion(result, evidence.file, evidence.version)
      }
    }
  })
  ctx.on('agent/context', (messages, signal) => {
    const { versions, reads } = state(signal)
    if (!versions.size) return
    const locations = new Map<ToolCall, Location>()
    const originals = new Map<string, Original>()
    let ordinal = 0
    for (const [index, message] of messages.entries()) {
      if (message.role !== 'assistant') continue
      for (const [offset, call] of message.calls.entries()) {
        ordinal++
        const at: Location = [index, offset]
        locations.set(call, at)
        const read = reads.get(call)
        if (
          read &&
          !originals.has(read.output) &&
          receipt(messages, ...at, read.source) === read.output
        )
          originals.set(read.output, { at, source: read.source, ordinal })
      }
    }
    for (const [file, evidence] of versions) {
      if (!evidence) continue
      if (evidence.initial) {
        evidence.visible = () =>
          messages[1]?.role === 'user' && messages[1].content.includes(evidence.output)
        if (!evidence.visible()) versions.delete(file)
        continue
      }
      const at = evidence.source && locations.get(evidence.source.call)
      if (!at || !visible(messages, ...at, evidence, originals)) versions.delete(file)
      else evidence.visible = () => visible(messages, ...at, evidence, originals)
    }
  })
  ctx.on('agent/finish', (signal) => {
    tasks.delete(signal)
  })
  return {
    // A search excerpt is never a read. Bind only complete, unmodified native reads
    // to the exact combined receipt. Don't publish reusable hashes in a partial view.
    sources(
      context: ToolContext,
      results: Outcome[],
      paths: string[],
      matches: ReadonlyMap<string, string>,
    ) {
      const proofs: Evidence[] = []
      const bodies: string[] = []
      for (const [i, result] of results.entries()) {
        const proof = publications.get(result)?.evidence
        const path = paths[i]!
        if (
          !proof ||
          proof.file !== resolve(root, path) ||
          !result.ok ||
          result.access !== 'read' ||
          result.transformed ||
          result.content !== proof.output ||
          matches.get(path) !== proof.identity + ':' + proof.version
        )
          return
        const prior = tasks.get(context.signal)?.versions.get(key(proof.file))
        if (
          prior?.initial &&
          prior.file === proof.file &&
          prior.identity === proof.identity &&
          prior.version === proof.version &&
          prior.visible?.()
        ) {
          // A reference never grants a fresh whole-file edit if the attachment is evicted.
          bodies.push(path + ' (see attachment)')
        } else {
          proofs.push(proof)
          bodies.push(path + ' (full)\n' + proof.output.slice(proof.output.indexOf('\n') + 1))
        }
      }
      const content = bodies.join('\n')
      if (results.length !== paths.length || content.length > 8192) return
      return pagedRead(
        context,
        (cap) =>
          content.length <= cap ? content : clip('Matches only:\n' + paths.join('\n'), cap),
        (result) => {
          confirmGroup(result, results, paths, proofs)
          groups.set(result, { proofs, content })
        },
      )
    },
    prime(signal: AbortSignal, file: string, revision: Snapshot, output: string) {
      const versions = state(signal).versions
      const evidence: Evidence = {
        file,
        initial: true,
        output: JSON.stringify(output),
        version: revision.version,
        identity: identity(revision.stat),
      }
      const path = key(file)
      versions.set(path, evidence)
      return () => versions.get(path) === evidence
    },
    remember(
      signal: AbortSignal,
      file: string,
      revision: Pick<Snapshot, 'version' | 'stat'>,
      output: string,
      submitted?: string,
    ) {
      // Nested reads have a separate signal. Track their receipts without
      // granting the outer turn a whole-file edit from an excerpt.
      state(signal).versions.set(key(file), {
        file,
        output,
        submitted,
        version: revision.version,
        identity: identity(revision.stat),
      })
    },
    // A partial read can retire an obsolete attachment, never prove a full read.
    observe(signal: AbortSignal, file: string, revision: Snapshot) {
      const versions = tasks.get(signal)?.versions
      const path = key(file)
      const evidence = versions?.get(path)
      if (evidence === null) return 'stale'
      if (!versions || !evidence) return
      if (evidence.version !== revision.version || evidence.identity !== identity(revision.stat)) {
        versions.set(path, null)
        return 'stale'
      }
      if (evidence.file === file && evidence.visible?.()) return 'current'
      return
    },
    invalidate,
  }
}
