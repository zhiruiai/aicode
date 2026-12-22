import { configuration } from '../model/config.ts'
import { switchableModelFromEnv } from '../model/index.ts'
import { levels } from '../model/thinking.ts'

function select(id: string, name: string, currentValue: string, values: string[]) {
  const options = values.map((value) => ({ value, name: value }))
  return { type: 'select', id, category: id, name, currentValue, options }
}

/** Only the startup provider and explicitly scoped models may receive editor context. */
export function acpModels(env = process.env) {
  const { provider, protocol } = configuration(env)
  const { model, models, switchModel } = switchableModelFromEnv(env)
  const { current, scope, thinking } = models.snapshot()
  const prefix = provider + '/'
  const ids = [...new Set([current, ...scope])]
    .filter((id) => id.startsWith(prefix))
    .map((id) => id.slice(prefix.length))
  const choices = ids.map((id) => ({ id, levels: levels(protocol, id) }))

  function session() {
    let selected = choices[0]!
    let level = thinking
    return {
      options: () => [
        select('model', 'Model', selected.id, ids),
        select('thought_level', 'Thinking', level, selected.levels),
      ],
      set(id: string, value: string) {
        if (id === 'model') {
          const next = choices.find((item) => item.id === value)
          if (!next) return false
          selected = next
          if (!selected.levels.includes(level)) level = 'default'
        } else if (id === 'thought_level' && selected.levels.includes(value)) level = value
        else return false
        return true
      },
      // The bridge runs one prompt at a time. Bind its selection only when it owns the slot.
      activate() {
        const name = prefix + selected.id
        if (models.snapshot().current !== name) switchModel(selected.id)
        if (models.snapshot().thinking !== level) models.think(level)
        return name
      },
    }
  }
  return { model, catalog: { thinking, models: choices }, session }
}

export type AcpModels = ReturnType<typeof acpModels>
