import type { AcpProcess } from '@codexhost/adapter-acp'
import type { HarnessInspection, ResumeSessionInput } from '@codexhost/harness-adapter'
import { harnessInspectionSchema } from '@codexhost/shared-contracts'

export type Ready = Extract<HarnessInspection, { status: 'ready' }>
type Preferences = Pick<ResumeSessionInput, 'model' | 'thinkingOptionId' | 'permissionModeId'>
type Options = { id: string; currentValue: unknown }[]

export function catalog(
  report: {
    model: string
    models: { id: string; levels: string[] }[]
    thinking: string
    modes: {
      currentModeId: string
      availableModes: { id: string; name: string; description: string }[]
    }
  },
  capabilities: Ready['capabilities'],
) {
  const levels = new Set(report.models.flatMap((model) => model.levels))
  return harnessInspectionSchema.parse({
    status: 'ready',
    capabilities: {
      ...capabilities,
      configuration: { ...capabilities.configuration, selectThinkingOption: levels.size > 1 },
    },
    catalog: {
      models: report.models.map(({ id, levels }) => ({
        ref: { id },
        label: id.slice(0, 256),
        supportedThinkingOptionIds: levels,
      })),
      defaultModel: { id: report.model },
      thinkingOptions: [...levels].map((id) => ({ id, label: id })),
      defaultThinkingOptionId: report.thinking,
    },
    permissionModes: {
      modes: report.modes.availableModes.map(({ id, name, description }) => ({
        id,
        label: name,
        description,
      })),
      defaultModeId: report.modes.currentModeId,
    },
  })
}

export function choose(ready: Ready, input: Preferences, prior?: Settings) {
  const { catalog, permissionModes } = ready
  const ref = input.model ?? prior?.model ?? catalog.defaultModel
  const model = catalog.models.find((entry) => entry.ref.id === ref?.id)
  const mode = input.permissionModeId ?? prior?.permissionModeId ?? permissionModes?.defaultModeId
  if (!model || ref?.serviceTier || !mode || !permissionModes?.modes.some((m) => m.id === mode))
    return
  const levels = model.supportedThinkingOptionIds ?? []
  const previous = prior?.thinkingOptionId ?? catalog.defaultThinkingOptionId
  const level =
    input.thinkingOptionId ?? (previous && levels.includes(previous) ? previous : levels[0])
  if (!level || !levels.includes(level)) return
  return { model: model.ref, thinkingOptionId: level, permissionModeId: mode }
}

export type Settings = Required<Preferences>

// Apply changes to the same native session. A stale catalog must never silently select a fallback.
export async function configure(
  acp: AcpProcess,
  sessionId: string,
  prior: Settings | { configOptions?: Options | null },
  next: Settings,
) {
  const current =
    'model' in prior
      ? {
          model: prior.model.id,
          thought_level: prior.thinkingOptionId,
          mode: prior.permissionModeId,
        }
      : values(prior.configOptions)
  if (!current.mode || !current.model || !current.thought_level)
    throw Error('Incomplete AICode configuration')
  let result = current
  for (const [configId, value] of [
    ['mode', next.permissionModeId],
    ['model', next.model.id],
    ['thought_level', next.thinkingOptionId],
  ] as const) {
    if (result[configId] === value) continue
    const response = await acp.bounded(
      acp.connection.setSessionConfigOption({ sessionId, configId, value }),
    )
    result = values(response.configOptions)
  }
  if (
    result.mode !== next.permissionModeId ||
    result.model !== next.model.id ||
    result.thought_level !== next.thinkingOptionId
  )
    throw Error('Unexpected AICode configuration')
}

function values(options?: Options | null) {
  const find = (id: string) => options?.find((option) => option.id === id)?.currentValue
  return { mode: find('mode'), model: find('model'), thought_level: find('thought_level') }
}
