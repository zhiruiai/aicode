import { switchableModelFromEnv } from '../model/index.ts'

function select(id: string, name: string, currentValue: string, values: string[]) {
  const options = values.map((value) => ({ value, name: value }))
  return { type: 'select', id, category: id, name, currentValue, options }
}

/** Only the startup model and explicitly scoped models may receive editor context. */
export function acpModels(env = process.env) {
  const { model, models, scopedModels } = switchableModelFromEnv(env)
  const { current, scope, thinking } = models.snapshot()
  const home = current.slice(0, current.indexOf('/') + 1)
  // Keep existing IDs within one provider. Qualify every choice when routes can overlap.
  const prefix = scope.some((id) => !id.startsWith(home)) ? '' : home
  const choices = Array.from(scopedModels(), ([route, levels]) => ({
    id: route.slice(prefix.length),
    levels,
  }))
  const ids = choices.map(({ id }) => id)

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
        if (models.snapshot().current !== name) models.select(name === current ? '' : name)
        if (models.snapshot().thinking !== level) models.think(level)
        return name
      },
    }
  }
  // --doctor merges this into modelInfo. The default must match an ID in its catalog.
  const catalog = { ...(!prefix && { model: current }), thinking, models: choices }
  return { model, catalog, session }
}

export type AcpModels = ReturnType<typeof acpModels>
