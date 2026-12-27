import { resolve } from 'node:path'
import type { Context } from 'cordis'
import type { Message, ToolCall } from '../../contracts.ts'
import { toolArgs } from '../../shared.ts'
import { outputReference } from '../context.ts'
import { confirmVersion } from '../context-reads.ts'
import { identity, type Snapshot } from './files.ts'
import { numberedLines } from './scan.ts'

export interface Version {
  version: string
  identity: string
}

interface Source {
  call: ToolCall
  raw: string
  name: string
  id: string
}
type Reads = WeakMap<ToolCall, { source: Source; output: string }>
type Location = [index: number, offset: number]
type Original = { at: Location; source: Source; ordinal: number }
interface Evidence extends Version {
  output: string
  initial?: boolean
  submitted?: string
  source?: Source
  visible?: () => boolean
}

// Check the actual pair when the next tool asks for a version. Other context
// listeners may have redacted or replaced either message in the meantime.
function receipt(messages: readonly Message[], index: number, offset: number, source: Source) {
  const assistant = messages[index]
  const result = messages[index + offset + 1]
  if (assistant?.role !== 'assistant' || result?.role !== 'tool') return
  const call = assistant.calls[offset]
  if (
    call !== source.call ||
    call.arguments !== source.raw ||
    call.name !== source.name ||
    call.id !== source.id ||
    result.id !== source.id
  )
    return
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
  if (text === output || (text.startsWith(output) && text[output.length] === '\n')) return true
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
  const tasks = new WeakMap<AbortSignal, { versions: Map<string, Evidence>; reads: Reads }>()
  function state(signal: AbortSignal) {
    let task = tasks.get(signal)
    if (!task) {
      task = { versions: new Map(), reads: new WeakMap() }
      tasks.set(signal, task)
    }
    return task
  }
  ctx.on('tool/end', (call, result, signal) => {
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
    const evidence = pending.versions.get(file)
    if (!evidence || result.content !== evidence.output) return
    if (call.name === 'edit' && (args.whole !== true || args.new !== evidence.submitted)) return
    if (call.name === 'write' && args.content !== evidence.submitted) return
    evidence.source = { call, raw: call.arguments, name: call.name, id: call.id }
    if (call.name === 'read') {
      pending.reads.set(call, { source: evidence.source, output: evidence.output })
      confirmVersion(result, file, evidence.version)
    } else if (
      call.name === 'edit' &&
      evidence.submitted !== undefined &&
      evidence.submitted.length <= 24000
    ) {
      const { source, submitted } = evidence
      confirmVersion(result, file, evidence.version, {
        intact: (messages, offset) => receipt(messages, 0, offset, source) !== undefined,
        numberedRows: () => numberedLines(submitted, 300).rows,
      })
    }
    delete evidence.submitted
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
    prime(signal: AbortSignal, file: string, revision: Snapshot, output: string) {
      const versions = state(signal).versions
      const evidence: Evidence = {
        initial: true,
        output: JSON.stringify(output),
        version: revision.version,
        identity: identity(revision.stat),
      }
      versions.set(file, evidence)
      return () => versions.get(file) === evidence
    },
    remember(
      signal: AbortSignal,
      file: string,
      revision: Pick<Snapshot, 'version' | 'stat'>,
      output: string,
      submitted?: string,
    ) {
      tasks.get(signal)?.versions.set(file, {
        output,
        submitted,
        version: revision.version,
        identity: identity(revision.stat),
      })
    },
    get(signal: AbortSignal, file: string): Version | undefined {
      const evidence = tasks.get(signal)?.versions.get(file)
      return evidence?.visible?.() ? evidence : undefined
    },
    invalidate: (signal: AbortSignal, file: string) => tasks.get(signal)?.versions.delete(file),
  }
}
