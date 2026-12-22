import { AcpTurnOutput, groupReplayTurns, type AcpToolState } from '@codexhost/adapter-acp'
import {
  parseHostUsage,
  type HostEvent,
  type HostItemSnapshot,
  type HostTurnSnapshot,
  type HostUsage,
} from '@codexhost/harness-adapter'
import {
  hostTurnIdSchema,
  type HostTurnId,
  type JsonObject,
  type NativeSessionRef,
} from '@codexhost/shared-contracts'

export type Update = Parameters<AcpTurnOutput['update']>[0]

// Only project the progress path. Full approval parameters may include file contents.
function toolArguments({ title, rawInput, content }: AcpToolState): JsonObject {
  const path =
    rawInput &&
    typeof rawInput === 'object' &&
    'path' in rawInput &&
    typeof rawInput.path === 'string'
      ? rawInput.path
      : undefined
  if (title !== 'list') return path ? { path } : { description: '参数已省略' }
  const target = path === '.' ? '工作区根目录' : (path ?? '查看工作区文件')
  const result = content?.[0]
  const description =
    result?.type === 'content' && result.content.type === 'text'
      ? target + ' · ' + result.content.text
      : target
  return { description, ...(path && { path }) }
}

export function project(turnId: HostTurnId, publish?: (event: HostEvent) => void) {
  const items: HostItemSnapshot[] = []
  const output = new AcpTurnOutput({
    turnId,
    emit(event) {
      if (event.type === 'item.completed') items.push(event.snapshot)
      publish?.(event)
    },
    // The Host hides bare write/edit events when it can't derive a patch.
    classifyTool: (state) => ({
      type: 'toolExecution',
      toolName: 'aicode.' + (state.title ?? 'tool'),
      arguments: toolArguments(state),
    }),
  })
  return { output, items }
}

export function turnRef(session: NativeSessionRef, revision: number) {
  return { ...session, nativeTurnKey: String(revision) }
}

export function replay(session: NativeSessionRef, history: Update[]): HostTurnSnapshot[] {
  return groupReplayTurns(history).map(({ userChunks, updates }, index) => {
    const nativeTurnRef = turnRef(session, index + 1)
    const id = hostTurnIdSchema.parse(session.nativeSessionId + ':' + nativeTurnRef.nativeTurnKey)
    const { output, items } = project(id)
    for (const update of updates) output.update(update)
    output.finish({ status: 'succeeded' })
    const text = userChunks
      .map(({ update }) => (update.content.type === 'text' ? update.content.text : ''))
      .join('')
    return {
      nativeTurnRef,
      input: [{ type: 'text', text }],
      items,
      outcome: { status: 'succeeded' },
    }
  })
}

export function totals(usage: unknown, prior?: HostUsage | null): HostUsage | null {
  // Undefined means a new history. Null means an earlier turn lacks real measurements.
  if (prior === null || !usage || typeof usage !== 'object') return null
  if (!('inputTokens' in usage && 'outputTokens' in usage && 'cachedReadTokens' in usage))
    return null
  const { inputTokens, outputTokens, cachedReadTokens } = usage
  if (
    typeof inputTokens !== 'number' ||
    typeof outputTokens !== 'number' ||
    typeof cachedReadTokens !== 'number'
  )
    return null
  const input = inputTokens + (prior?.inputTokens ?? 0)
  const output = outputTokens + (prior?.outputTokens ?? 0)
  try {
    return parseHostUsage({
      inputTokens: input,
      outputTokens: output,
      cachedInputTokens: cachedReadTokens + (prior?.cachedInputTokens ?? 0),
      totalTokens: input + output,
    })
  } catch {
    return null
  }
}
