// Neutralize terminal escapes even when an escape sequence spans two deltas.
export function printable(text: string) {
  return text.replace(/(?![\n\t])[\p{Cc}\p{Bidi_Control}]/gu, '')
}

/** Best effort for user-visible exports and migrations, in addition to configured secrets. */
export function maskCredentials(text: string) {
  return text
    .replace(/\bBearer\s+[\w.+/=-]+/gi, 'Bearer [redacted]')
    .replace(
      /\b(api[_-]?key|token|password|secret)["']?\s*[:=]\s*["']?[^\s,;"']+/gi,
      '$1=[redacted]',
    )
    .replace(/\b(sk-|gh[pousr]_|github_pat_)[\w-]{12,}/g, '[redacted]')
}

export function historyMask(mask: (text: string) => string) {
  return (text: string) => maskCredentials(mask(printable(mask(text)))).toWellFormed()
}

/** Include named keys even after a provider has been disabled or removed from the list. */
export function secretNames(env: NodeJS.ProcessEnv) {
  return [
    'AICODE_API_KEY',
    'OPENROUTER_API_KEY',
    'OPENAI_API_KEY',
    'DEEPSEEK_API_KEY',
    'ANTHROPIC_API_KEY',
    'LLM_API_KEY',
    'AICODE_GIST_TOKEN',
    ...Object.keys(env).filter((name) => /^AICODE_[A-Z][A-Z0-9_]*_API_KEY$/i.test(name)),
  ]
}

/** One filter per text stream. Hold only a suffix that might start a split key. */
export function redactor(env: NodeJS.ProcessEnv = process.env, secrets?: ReadonlySet<string>) {
  const keys = secretNames(env).flatMap((name) => env[name] || [])
  const longestFirst = (a: string, b: string) => b.length - a.length
  keys.sort(longestFirst)
  const active = () =>
    secrets?.size ? [...keys, ...secrets].filter(Boolean).sort(longestFirst) : keys
  const mask = (text: string) => active().reduce((s, key) => s.replaceAll(key, '[redacted]'), text)
  let pending = ''
  return {
    mask,
    chunk(text?: string) {
      const value = pending + (text ?? '')
      pending = ''
      const candidates = active()
      if (text === undefined || !candidates.length) return mask(value)
      // A complete short credential can still be the beginning of a longer one.
      // Keep the undecided suffix raw until the longer match can be ruled out.
      let start = 0
      let result = ''
      for (let i = 0; i < value.length; i++) {
        for (const key of candidates) {
          if (value[i] !== key[0]) continue
          if (i + key.length > value.length && key.startsWith(value.slice(i))) {
            pending = value.slice(i)
            return result + value.slice(start, i)
          }
          if (!value.startsWith(key, i)) continue
          result += value.slice(start, i) + '[redacted]'
          start = i + key.length
          i = start - 1
          break
        }
      }
      return result + value.slice(start)
    },
  }
}
