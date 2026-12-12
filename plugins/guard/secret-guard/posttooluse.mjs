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

const response = event.tool_response
const asText = typeof response === 'string' ? response : JSON.stringify(response ?? '')
const { text, hits } = redact(asText)

if (hits.length === 0) passthrough()

const total = hits.reduce((n, h) => n + h.count, 0)
const classes = [...new Set(hits.map((h) => h.cls))].join(', ')

process.stdout.write(
  JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PostToolUse',
      updatedOutput: text,
      additionalContext:
        `secret-guard redacted ${total} credential-shaped value(s) (${classes}) from this ${event.tool_name} ` +
        `result before you saw it. Do not try to retrieve the raw value another way. If you need to know ` +
        `whether a credential is valid, use ${CONFIG.secretCommands[0] ?? 'your secret helper'}.`,
    },
    systemMessage: `secret-guard: redacted ${total} value(s) (${classes}) from ${event.tool_name} output.`,
  }),
)
