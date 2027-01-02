import { mkdtempDisposable } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { createHarness, modelFromEnv, rsi, type RsiRevision } from '../../src/index.ts'
import { broker, type Target } from '../compare/broker.ts'
import { limit } from '../eval/runner.ts'
import { proposalRevision, type Evaluation } from '../../src/plugins/rsi/training.ts'

export async function propose(
  target: Target,
  send: typeof fetch,
  policy: RsiRevision,
  training: Evaluation,
  decisions: object[],
  log: (entry: object) => void,
) {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'aicode-proposal-'))
  const signal = AbortSignal.timeout(120000)
  // Constrain local generation. The trainer independently validates every result.
  const schema = target.url.startsWith('http://127.0.0.1:')
    ? z.toJSONSchema(proposalRevision, {
        io: 'input',
        target: 'draft-7',
        override: ({ jsonSchema }) => {
          delete jsonSchema.pattern
        },
      })
    : undefined
  await using service = await broker({ ...target, maxRequests: 1 }, signal, send, { schema })
  const model = modelFromEnv({
    AICODE_PROVIDER: 'custom',
    AICODE_BASE_URL: service.url,
    AICODE_MODEL: target.model,
    AICODE_API_KEY: service.token,
  })
  const app = await createHarness({
    root: dir.path,
    model,
    plugins: [rsi(policy)],
    learn: false,
    steps: 1,
    maxOutput: 4096,
  })
  try {
    const budget = target.maxRequests ?? limit
    const creating = training.runs.some((row) => row.some((s) => s.creation))
    const request = [
      'Improve the current harness. Return only one JSON object with focus, progress, omit, prompt and program. Change the behavior implicated by the last rejection.',
      'Write 1-3 ordered rules. First match per tool turn wins. A rule has a when array of 1-4 AND conditions [counter,operator,integer 0..1000], operators = >= <=. Put actions alongside when.',
      ...(schema || creating
        ? []
        : ['Rule syntax: {"when":[["editErrors",">=",1]],"prefer":"read"}']),
      ...(creating
        ? [
            'Use a single generate rule. Copy focus, progress, omit and prompt unchanged. A rule may include a one-line hint of at most 200 characters.',
          ]
        : [
            'Counters: step, left (requests), focused (all named files attached on step 1, else 0), files (TS/JS files edited), editErrors (last batch), errors (active compiler errors), probes, isolated, verified (explicit probes, no workspace loaded, passed workspace assertions respectively, since last edit).',
            'Actions: prefer moves edit, code (map, impact, rename preview, probe), read or search (literal across files) to the front. hint is optional one-line advice <=200 characters. Include at least one tool action.',
            budget >= 5
              ? 'deferProbe:true pauses probes for one turn after a full batch of reusable workspace assertions, with >2 requests remaining and no errors.'
              : 'Use prefer, not deferProbe, at this budget.',
          ]),
      'focus preloads named files. progress reports repeated experiments. Copy omit unchanged. prompt is optional advice up to 480 characters, use "" if unnecessary. No solutions, names, paths or code.',
      `${training.runs[0]!.length} attempt(s) per task, ${budget} requests each. ! means tool error. rules maps steps to zero-based rule indices. firstEdit and finalCode grade the first changed batch and final files. repeatedProbes counts extra explicit probes without intervening edits.`,
      ...(creating
        ? [
            'For empty workspaces include a rule {"when":[["creating","=",1]],"generate":{"mode":"direct","planTokens":256,"maxTokens":7168}}. Choose your own values. generate is a tool action. Keep generation advice in its hint. Leave unrelated tasks unchanged.',
            'direct targets complete creation, staged saves a runnable core then refines via edits. planTokens 64..1024 is a planning target, not a separate provider limit. maxTokens 3072..8192 caps reasoning AND implementation together on first generation. The host locks model and effort. After truncation split=1, the host restores headroom for smaller steps.',
            'Optional generate.review="focused" narrows a passing screenshot review to read/search/edit for one turn. Use it to prevent unnecessary investigation. Defects retain full tools.',
            'creation reports firstWriteMs, truncations and optional measured reasoningTokens. Leave headroom above the intended implementation size. Hard cutoffs discard entire calls. Minimize rework after a correct write. Preserve browser interactions, visual quality, checks and permissions.',
          ]
        : [
            'Only existing files may be edited. When context suffices, combine related files in edit.files. Use search with read:true to inspect matches. Preserve necessary discovery.',
          ]),
      'firstMutationOk includes rejected proposals. earlyRule requires a tool change by the first attempted edit.',
      ...(training.savedReads
        ? [
            'savedReads counts reads of a version just written, even on a new range. Skip redundant confirmation only when existing checks suffice. Keep investigation of failures.',
          ]
        : []),
      ...(creating
        ? []
        : [
            'standalone counts probe-only requests after edits. confirmed counts fresh reusable workspace checks since the last edit. Fold positive consumer assertions with independent expected types into the last related edit via edit.probe. Keep necessary negative checks.',
          ]),
      'finalReply measures the last answered request. textChars counts visible text. Output tokens may include reasoning. Keep reports concise without skipping checks or requested details.',
      'Preserve delivery, final code passes, checks and target metrics per task. On at least two tasks trigger a tool change on an improved attempt: raise delivery or clean first edits, reach a correct edit in fewer requests with fewer total requests, reduce rereads or repeated probes or replace standalone checks with confirmed checks in fewer requests. Reduce tokens and time per pass including failures. Avoid rejected candidates.',
      JSON.stringify({ policy, training: training.runs, decisions }),
    ].join('\n')
    const result = await app.agent
      .run(request, { signal, retry: { enabled: false } })
      .catch((err: unknown) => {
        if (service.stats.unmetered || signal.aborted) throw err
        if (
          err instanceof Error &&
          /^(Empty model response|Incomplete model response \((?:length|max_tokens|content_filter)\))$/.test(
            err.message,
          )
        )
          return undefined
        throw err
      })
    if (service.stats.unmetered || service.stats.requests !== 1)
      throw Error('Incomplete proposal usage')
    if (!result) return
    const text = result.answer.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, '$1')
    try {
      return JSON.parse(text) as unknown
    } catch {
      return
    }
  } finally {
    log({
      stage: 'proposal',
      thinking: target.thinking ?? 'default',
      generation: decisions.length + 1,
      usage: service.stats,
      usageByRequest: service.usageByRequest,
    })
    await app.fiber.dispose()
  }
}
