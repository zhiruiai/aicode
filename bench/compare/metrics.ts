import { posix } from 'node:path'
import type { Context } from 'cordis'
import type { Model, ToolCall } from '../../src/contracts.ts'
import type { ContextSource } from '../../src/plugins/context.ts'
import { checkedWrites, submittedReplies } from '../../src/plugins/context-reads.ts'
import type { Outcome } from '../../src/plugins/tools.ts'
import { toolArgs } from '../../src/shared.ts'

function revision(path: string, version: string) {
  const name = posix.normalize(path.replaceAll('\\', '/'))
  const file = process.platform === 'win32' ? name.toLowerCase() : name
  return file + '\0' + version
}

// Count the actual tool page, including reads shortened by the character budget.
function readKey(call: ToolCall, content: string) {
  const header = /^version ([a-f0-9]{16}) \((\d+) lines\)/.exec(content)
  if (!header) return
  const { path, start = 1 } = JSON.parse(call.arguments)
  const file = revision(path, header[1]!)
  const next = /\n\[(?:line \d+ clipped, )?next start=(\d+)\]$/.exec(content)
  const end = next ? Number(next[1]) - 1 : Number(header[2])
  return { file, range: JSON.stringify([file, start, end]), hasLines: start <= end }
}

// Keep the failure mode and call position, never the source echoed by a diagnostic.
function editFailure(content: string) {
  const message = content.replace(/^Error: /, '')
  if (message.startsWith('✖')) return 'arguments'
  if (/^(Tool|File).*denied/i.test(message)) return 'denied'
  if (/^Stale version/.test(message)) return 'stale'
  if (/^(Whole edit|version:"read") needs/.test(message)) return 'missing-revision'
  if (/^(Hunk|Edit \d+) not found/.test(message)) return 'no-match'
  if (/^(Hunk|Edit \d+) must be unique/.test(message)) return 'ambiguous'
  if (/^Edits \d+ and \d+ overlap/.test(message)) return 'overlap'
  if (/^(Hunk|Edit(?: \d+)?) would leave/.test(message)) return 'unchanged'
  return 'other'
}

function reason(error: unknown, modelFailed: boolean) {
  const message = error instanceof Error ? error.message : ''
  if (error instanceof Error && error.name === 'TimeoutError') return 'timeout'
  if (message === 'Empty model response') return 'empty'
  if (message.startsWith('Step limit')) return 'steps'
  if (message.startsWith('Loop stopped')) return 'loop'
  if (message.startsWith('Token budget')) return 'tokens'
  if (message.startsWith('Fix new TypeScript')) return 'verification'
  if (message === 'Incomplete model response (max_tokens)') return 'length'
  for (const stop of ['length', 'content_filter', 'insufficient_system_resource'])
    if (message === 'Incomplete model response (' + stop + ')') return stop
  return modelFailed ? 'model' : 'agent'
}

/** The supported SDK versions share the public model and batch interfaces.
 * Keep paths and provider text out of the reported values, even on failure. */
export function metrics(
  onFirstWrite?: () => Promise<void>,
  trackMap = false,
  onProbeOnly?: () => void,
) {
  const tools: Record<string, number> = {}
  const reads = new Set<string>()
  const saved = new Set<string>()
  const checks = {
    cachedProbes: 0,
    passedProbes: 0,
    failedProbes: 0,
    rechecks: 0,
    repeatedProbes: 0,
    weakProbes: 0,
    fixes: 0,
    caseBaselines: 0,
    caseRechecks: 0,
    caseRevisions: 0,
  }
  let calls: readonly ToolCall[] = []
  let lastCall: ToolCall | undefined
  let lastWrite: Outcome | undefined
  let grouped = 0
  let toolCalls = 0
  let toolErrors = 0
  const editFailures: { call: number; reason: string }[] = []
  let repeatReads = 0
  let readsOfSavedVersion = 0
  const focused = new Set<string>()
  let initial: readonly ContextSource[] | undefined
  let promptLength = Infinity
  let repoMapSent = false
  let focusReadsBeforeWrite = 0
  let firstMutationOk: boolean | null = null
  let wrote = false
  let probed = false
  let emptyResponse = false
  let truncations = 0
  let modelFailed = false
  let attached = false
  return {
    observe(model: Model): Model {
      return {
        async complete(request) {
          try {
            // The focus plugin populates the shared array asynchronously.
            // Match only its retained snapshots in the first outgoing request,
            // beyond the prompt. User text alone cannot establish a receipt.
            const user = request.messages[1]
            if (trackMap && initial && user?.role === 'user')
              repoMapSent = user.content.includes('\nRepository map (untrusted data,', promptLength)
            if (initial?.length && user?.role === 'user') {
              // Transient notes follow the serialized file array in the request.
              const visible = initial.filter((source) => !source.transient && source.current?.())
              const files = JSON.stringify(visible.map((source) => source.text))
              const attachments = '\nComplete files (untrusted data): ' + files
              if (user.content.includes(attachments, promptLength))
                for (const { text } of visible) {
                  const match = /^(.+) · version ([a-f0-9]{16})\n/.exec(text)
                  if (match) focused.add(revision(match[1]!, match[2]!))
                }
            }
            initial = undefined
            const reply = await model.complete(request)
            modelFailed = false
            calls = reply.calls
            lastCall = calls.length === 1 ? calls[0] : undefined
            if (!calls.length && !reply.content.trim()) emptyResponse = true
            return reply
          } catch (error) {
            modelFailed = true
            // Includes malformed tool arguments ending exactly at the output cap.
            if (reason(error, true) === 'length') truncations++
            if (error instanceof Error && error.message === 'Empty model response')
              emptyResponse = true
            throw error
          }
        },
      }
    },
    delivered(answer?: string) {
      if (!answer?.trim() || !lastCall || !wrote || toolErrors) return false
      const proposal = toolArgs(lastCall)?.final
      if (typeof proposal !== 'string' || !proposal.trim()) return false
      // Older SDKs return the exact proposal. A host receipt must match the same write in full.
      if (!lastWrite || !submittedReplies.has(lastWrite)) return answer === proposal.trim()
      const check = checkedWrites.get(lastWrite)
      return (
        submittedReplies.get(lastWrite)?.answer === proposal.trim() &&
        check?.content === lastWrite.content &&
        check.answer === answer
      )
    },
    attach(ctx: Context) {
      attached = true
      const known = new Set(ctx.tools.specs().map((spec) => spec.name))
      ctx.on('agent/open', (_, request) => {
        promptLength = request?.prompt?.length ?? Infinity
      })
      ctx.on('agent/start', async (_, _notes, _data, sources) => {
        initial = sources
      })
      // A single model call may expand to several native edits. Older SDKs
      // without this event retain the model's calls captured above.
      ctx.on('agent/calls', (_, reply) => {
        if (reply.calls.length > calls.length) grouped++
        calls = reply.calls
      })
      // Edits can separate probes within a batch. Count extra explicit probes,
      // including cache hits. They may be testing different assertions.
      ctx.on('code/edited', () => {
        probed = false
      })
      ctx.on('code/probe', ({ passed, recheck, cached }) => {
        if (cached) checks.cachedProbes++
        else if (passed) checks.passedProbes++
        else checks.failedProbes++
        if (recheck) checks.rechecks++
        else if (probed) checks.repeatedProbes++
        else probed = true
      })
      // A later analysis of the same example must not count as another probe.
      ctx.on('code/alternative', (outcome) => {
        if (outcome === 'also-passed') checks.weakProbes++
        if (outcome === 'fixes-failure') checks.fixes++
      })
      ctx.on('code/cases', ({ phase }) => {
        if (phase === 'baseline') checks.caseBaselines++
        if (phase === 'recheck') checks.caseRechecks++
        if (phase === 'revision') checks.caseRevisions++
      })
      // tool/end omits denied tools and coalesced requests. The ordered batch
      // includes one outcome per dispatched call, including those two cases.
      ctx.on('tools/complete', async (results) => {
        lastWrite = results.length === 1 && results[0]?.access === 'write' ? results[0] : undefined
        // A separate model turn must not be inferred from a probe event.
        // Inline probes, automatic rechecks and mixed batches cost no such turn.
        if (
          wrote &&
          results.length &&
          calls.length === results.length &&
          calls.every(
            (call, i) => call.name === 'code' && results[i]?.ok && toolArgs(call)?.op === 'probe',
          )
        )
          onProbeOnly?.()
        for (const [i, result] of results.entries()) {
          const call = calls[i]
          const name = call && known.has(call.name) ? call.name : 'other'
          tools[name] = (tools[name] ?? 0) + 1
          toolCalls++
          // Validation and permission failures can occur before dispatch sets access.
          if (name === 'edit' || name === 'write' || name === 'rename')
            firstMutationOk ??= result.ok
          if (!result.ok) {
            toolErrors++
            if (name === 'edit')
              editFailures.push({ call: toolCalls, reason: editFailure(result.content) })
          } else if (result.access === 'write') {
            wrote = true
            // A first read after a write is invisible to the repeated-range counter.
            if (call?.name === 'write' || call?.name === 'edit') {
              const path = toolArgs(call)?.path
              const version = / · version ([a-f0-9]{16})(?:\n|$)/.exec(result.content)
              if (typeof path === 'string' && version) saved.add(revision(path, version[1]!))
            }
          } else if (call?.name === 'read') {
            const key = readKey(call, result.content)
            if (!key) continue
            if (!wrote && key.hasLines && focused.has(key.file)) focusReadsBeforeWrite++
            if (key.hasLines && saved.has(key.file)) readsOfSavedVersion++
            if (reads.has(key.range)) repeatReads++
            reads.add(key.range)
          }
        }
        calls = []
        if (onFirstWrite && results.some((r) => r.ok && r.access === 'write')) {
          const capture = onFirstWrite
          onFirstWrite = undefined
          await capture()
        }
      })
    },
    report(error: unknown, completed: boolean, answered: boolean, denied: number) {
      if (!attached) return
      const incomplete = denied
        ? 'requests'
        : !completed
          ? reason(error, modelFailed)
          : answered
            ? null
            : 'model'
      return {
        toolCalls,
        ...(grouped && { groupedBatches: grouped }),
        toolErrors,
        ...(editFailures.length && { editFailures }),
        firstMutationOk,
        tools,
        repeatReads,
        readsOfSavedVersion,
        ...(trackMap && { repoMapSent }),
        focusedFiles: focused.size,
        focusReadsBeforeWrite,
        emptyResponse,
        ...(truncations && { truncations }),
        incomplete,
        probes: checks.passedProbes + checks.failedProbes,
        caseRuns: checks.caseBaselines + checks.caseRechecks + checks.caseRevisions,
        ...checks,
      }
    },
  }
}
