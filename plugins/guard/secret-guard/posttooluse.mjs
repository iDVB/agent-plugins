#!/usr/bin/env node
/**
 * PostToolUse hook — backstop for everything the Bash wrapper cannot reach.
 *
 * The PreToolUse wrapper only filters Bash. Read, Grep, WebFetch and MCP tools return
 * their own payloads, and those can carry a credential just as easily (reading a stray
 * .env, fetching a URL with a token in it, an MCP server echoing its config).
 *
 * `updatedOutput` replaces what the model is shown. Two honest limits, both stated in
 * the write-up: the tool has already run, and for Bash the raw bytes have already been
 * streamed to the operator's terminal before this hook is reached. This layer protects
 * the model's context and the transcript, not the scrollback — which is exactly why the
 * PreToolUse wrapper, not this hook, is the primary control for Bash.
 *
 * Codex (`--harness codex`): PostToolUse cannot replace output, only block it (`decision: "block"` +
 * `reason`, which the model gets instead of the result). So the reason carries the redacted output.
 * Codex reads files through shell commands, so its hooks file runs this on Bash too.
 */
import { readFileSync } from 'node:fs'

import { CONFIG } from './lib/config.mjs'
import { redact } from './lib/patterns.mjs'

function passthrough() {
  process.exit(0)
}

let event
try {
  event = JSON.parse(readFileSync(0, 'utf8'))
} catch {
  passthrough()
}

const HARNESS_AT = process.argv.indexOf('--harness')
const HARNESS = HARNESS_AT > 1 && process.argv[HARNESS_AT + 1] === 'codex' ? 'codex' : 'claude'
/** Most of a redacted Codex result that goes back in the block reason. */
const CODEX_MAX = 40000

/** The result as text: a string, (Codex) a shell result's output/stdout/stderr, or JSON. */
function responseText(response) {
  if (typeof response === 'string') return response
  if (HARNESS === 'codex' && response && typeof response === 'object') {
    const str = (k) => (typeof response[k] === 'string' && response[k] ? response[k] : null)
    const whole = str('output') ?? str('aggregated_output') ?? str('formatted_output')
    if (whole) return whole
    const parts = [str('stdout'), str('stderr')].filter(Boolean)
    if (parts.length > 0) return parts.join('\n')
  }
  return JSON.stringify(response ?? '')
}

const { text, hits } = redact(responseText(event.tool_response))

if (hits.length === 0) passthrough()

const total = hits.reduce((n, h) => n + h.count, 0)
const classes = [...new Set(hits.map((h) => h.cls))].join(', ')
const helper = CONFIG.secretCommands[0] ?? 'your secret helper'

if (HARNESS === 'codex') {
  const shown = text.length > CODEX_MAX ? `${text.slice(0, CODEX_MAX)}\n[… ${text.length - CODEX_MAX} more characters withheld]` : text
  process.stdout.write(
    JSON.stringify({
      decision: 'block',
      reason:
        `secret-guard: this ${event.tool_name} result contained ${total} credential-shaped value(s) (${classes}). ` +
        `Codex can't redact a result in place, so the raw result is withheld; this is it with the values replaced. ` +
        `Do not try to retrieve the raw value another way. To check a credential, use ${helper}.\n\n${shown}`,
    }),
  )
  process.exit(0)
}

process.stdout.write(
  JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PostToolUse',
      updatedOutput: text,
      additionalContext:
        `secret-guard redacted ${total} credential-shaped value(s) (${classes}) from this ${event.tool_name} ` +
        `result before you saw it. Do not try to retrieve the raw value another way. If you need to know ` +
        `whether a credential is valid, use ${helper}.`,
    },
    systemMessage: `secret-guard: redacted ${total} value(s) (${classes}) from ${event.tool_name} output.`,
  }),
)
