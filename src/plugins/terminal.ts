import type { Plugin } from '../core/index.ts'
import type { AgentEvent, Result } from './agent.ts'
import type { AlternativeResult } from './code/index.ts'
import { printable } from './redaction.ts'
export { printable }

// An approval must show argv losslessly, including characters stripped by printable().
export function commandPreview(argv: readonly string[]): string {
  return JSON.stringify(argv, null, 2).replace(
    /(?!\n)[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\p{Zl}\p{Zp}]/gu,
    (char) =>
      char
        .split('')
        .map((unit) => '\\u' + unit.charCodeAt(0).toString(16).padStart(4, '0'))
        .join(''),
  )
}

export function alternativeLabel(outcome: AlternativeResult) {
  return outcome === 'also-passed'
    ? '两种实现都通过了当前示例，请补充能区分两者的用例'
    : '候选改法在内存中通过了失败的示例，尚未写入'
}

export function terminal(json: boolean, finalOnly = false) {
  let streamed = false
  function finishLine() {
    if (streamed) process.stdout.write('\n')
    streamed = false
  }
  function line(value: unknown) {
    process.stdout.write(JSON.stringify(value) + '\n')
  }
  const plugin: Plugin = {
    name: 'terminal',
    apply(ctx) {
      ctx.on('code/alternative', (outcome) => {
        if (json) line({ type: 'type_alternative', outcome })
        else process.stderr.write('△ ' + alternativeLabel(outcome) + '\n')
      })
      ctx.on('code/cases', ({ phase, passed, total }) => {
        if (json) line({ type: 'type_cases', phase, passed, total })
        else process.stderr.write(`Type cases (${phase}): ${passed}/${total} passed\n`)
      })
      ctx.on('code/check', (errors) => {
        if (json) line({ type: 'diagnostics', count: errors.length })
        else
          process.stderr.write(
            errors.length
              ? '× ' + printable(errors.join('\n')) + '\n'
              : '✓ TS/JS local check passed\n',
          )
      })
      ctx.on('agent/finish', (_, ok) => {
        if (!ok && !json) finishLine()
      })
      ctx.on('verification/end', (ok) => {
        if (json) line({ type: 'verification', ok })
        else process.stderr.write(ok ? '✓ Verification passed\n' : '✗ Verification failed\n')
      })
      ctx.on('agent/recover', (_, before, after) => {
        if (json) line({ type: 'recover', before, after })
        else
          process.stderr.write(`Context reduced (~${before} → ${after} tokens), retrying once.\n`)
      })
      ctx.on('agent/event', (event: AgentEvent) => {
        if (json) return line(event)
        if (event.type === 'step' && event.split) {
          finishLine()
          process.stderr.write(
            'Output limit reached. Discarded incomplete response, continuing in smaller steps.\n',
          )
        }
        if (event.type === 'text') {
          if (finalOnly) return
          process.stdout.write(printable(event.text))
          streamed = true
        } else if (event.type === 'tools') {
          finishLine()
          process.stderr.write(
            `→ ${event.names.map((name) => printable(JSON.stringify(name))).join(', ')}\n`,
          )
        } else if (event.type === 'results' && event.ok.includes(false)) {
          process.stderr.write('Some tools failed. Results sent to model.\n')
        }
      })
    },
  }
  return {
    plugin,
    done(result: Result) {
      if (json) return line({ type: 'done', ...result })
      if (!streamed) console.log(printable(result.answer))
      finishLine()
      const { input, output, cached } = result.usage
      process.stderr.write(
        `${result.steps} steps · ${result.estimated ? '~' : ''}${input} in / ${output} out / ${cached} cached\n`,
      )
    },
  }
}
