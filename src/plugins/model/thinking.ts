// The default deliberately omits every vendor-specific field. Only offer
// distinct effective settings, e.g. DeepSeek maps "medium" and "xhigh" to high.
export function levels(provider: string, model: string): string[] {
  if (provider === 'deepseek') return ['default', 'off', 'low', 'high', 'max']
  if (provider === 'openrouter')
    return ['default', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
  if (provider === 'anthropic') {
    const values = ['default', 'low', 'medium', 'high']
    if (/^claude-(?:\w+-5|opus-4-[78])/.test(model)) values.push('xhigh')
    if (!/-4-5/.test(model)) values.push('max')
    return values
  }
  if (provider === 'openai') {
    if (/^gpt-4/.test(model)) return ['default']
    if (/^o[134]/.test(model)) return ['default', 'low', 'medium', 'high']
    if (/^gpt-5(?:$|-)/.test(model)) return ['default', 'minimal', 'low', 'medium', 'high']
  }
  return ['default', 'off', 'low', 'medium', 'high', 'xhigh']
}

export function effort(provider: string, model: string, level = 'default') {
  if (level === 'default') return {}
  const choices = levels(provider, model)
  if (!choices.includes(level))
    throw Error('Unsupported thinking level. Choose ' + choices.join(', '))
  if (provider === 'anthropic') return { output_config: { effort: level } }
  if (provider === 'openrouter') return { reasoning: { effort: level === 'off' ? 'none' : level } }
  if (provider === 'deepseek')
    return level === 'off'
      ? { thinking: { type: 'disabled' } }
      : { thinking: { type: 'enabled' }, reasoning_effort: level }
  return { reasoning_effort: level === 'off' ? 'none' : level }
}

export function wireProvider(endpoint: URL, messages: boolean) {
  if (messages) return 'anthropic'
  if (endpoint.hostname === 'api.deepseek.com') return 'deepseek'
  if (endpoint.hostname === 'api.openai.com') return 'openai'
  if (endpoint.hostname === 'openrouter.ai') return 'openrouter'
  return 'custom'
}
