export type Tone = 'text' | 'muted' | 'accent' | 'success' | 'warn' | 'error' | 'code'
type Span = [text: string, tone: Tone, bold?: boolean]
export interface Line {
  spans: Span[]
  prefix?: string
  repeat?: boolean
}
export interface MarkdownState {
  fence: string
  diff: boolean
}

export function diffTone(line: string): Tone {
  if (/^(?:@@|diff --git |index )/.test(line)) return 'accent'
  if (line.startsWith('+')) return 'success'
  if (line.startsWith('-')) return 'error'
  return 'text'
}

// Parse complete inline pairs only. An unfinished stream remains readable
// and no syntax marker is ever removed from fenced code or approval text.
function inline(text: string, heading = false): Span[] {
  const tone = heading ? 'accent' : 'text'
  const spans: Span[] = []
  let offset = 0
  for (const token of text.matchAll(/`([^`]+)`|\*\*([^*]+)\*\*/g)) {
    if (offset < token.index) spans.push([text.slice(offset, token.index), tone, heading])
    spans.push(token[1] ? [token[1], 'code'] : [token[2]!, tone, true])
    offset = token.index + token[0].length
  }
  if (offset < text.length) spans.push([text.slice(offset), tone, heading])
  return spans
}

function code(text: string) {
  const spans: Span[] = []
  const tokens =
    /(\/\/.*|^\s*#.*)|("[^"]*"|'[^']*'|`[^`]*`)|\b(?:const|let|var|type|interface|class|function|return|if|else|async|await|export|from|import|def|fn|for|while|true|false|null|new|throw)\b/g
  let offset = 0
  for (const token of text.matchAll(tokens)) {
    if (offset < token.index) spans.push([text.slice(offset, token.index), 'text'])
    spans.push([token[0], token[1] ? 'muted' : token[2] ? 'success' : 'code'])
    offset = token.index + token[0].length
  }
  if (offset < text.length) spans.push([text.slice(offset), 'text'])
  return spans
}

/** Visible, unstyled text first. Wrapping happens before terminal escapes. */
export function* markdown(text: string, state: MarkdownState): Generator<Line> {
  for (const raw of text.split('\n')) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)/.exec(raw)
    if (state.fence) {
      if (marker && marker[1]!.startsWith(state.fence) && !marker[2]!.trim()) {
        state.fence = ''
        state.diff = false
        yield { spans: [['╰─', 'muted']] }
      } else {
        yield { prefix: '│ ', repeat: true, spans: state.diff ? [[raw, diffTone(raw)]] : code(raw) }
      }
      continue
    }
    if (marker) {
      state.fence = marker[1]!
      const language = marker[2]!.trim()
      state.diff = /^(?:diff|patch)\b/i.test(language)
      yield {
        spans: [
          ['╭─ ', 'muted'],
          [language, 'accent', true],
        ],
      }
      continue
    }
    if (/^(?:@@|diff --git |--- )/.test(raw)) state.diff = true
    else if (!/^[ +-]/.test(raw)) state.diff = false
    if (state.diff) {
      yield { spans: [[raw, diffTone(raw)]] }
      continue
    }
    const heading = /^ {0,3}#{1,6}\s+(.+)/.exec(raw)
    const item = /^( {0,8})([-*+]|\d{1,4}[.)])\s+(.+)/.exec(raw)
    if (heading) yield { prefix: '▎ ', spans: inline(heading[1]!, true) }
    else if (item) {
      const bullet = item[2]!.length === 1 ? '•' : item[2]!
      yield { prefix: item[1]! + bullet + ' ', spans: inline(item[3]!) }
    } else {
      const tone = diffTone(raw)
      yield { spans: tone === 'text' ? inline(raw) : [[raw, tone]] }
    }
  }
}
