export const svgName = /^[a-z0-9_][a-z0-9_. -]*\.svg$/i
export const maxOutput = 8192

export interface ReferenceOptions {
  root: string
  home: string
  prompt: string
  url: string
  token: string
  model: string
  maxRequests?: number
  signal: AbortSignal
  paths: readonly string[]
  /** Also permit creation at the explicitly listed fixture paths. */
  allowCreate?: boolean
  repoMap?: boolean
  codeLib?: string
  isolated?: boolean
  sharedFocus?: boolean
  /** Actual SDK delivery. Tool-call arguments alone are not an answer. */
  onAnswer?: (answer: string) => void
  /** Empty isolated project. Collect an SVG created at the root instead of modifying fixtures. */
  svg?: boolean
}
