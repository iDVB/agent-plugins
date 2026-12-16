#!/usr/bin/env node
/**
 * PostToolUse: secret-value redaction in tool output. Never blocks a call; it only changes what the model sees.
 *
 * Claude Code: `updatedToolOutput` replaces the result before the model reads it, for built-in tools (Bash, Read,
 * Grep, WebFetch…) and MCP tools alike. It must keep the tool's output shape, so every string inside the result is
 * redacted in place (Bash: `stdout`, `stderr`). The tool has already run: for Bash the raw bytes reached the person's
 * terminal; this protects the model's context and the transcript.
 *
 * Codex (`--harness codex`): a hook can't replace a result, only withhold it (`decision: "block"` + `reason`, which the
 * model gets instead), so the reason carries the result with the values replaced.
 */
import { readFileSync } from 'node:fs'

import { isMain } from '../tools/lib/is-main.mjs'
import { redact } from './lib/patterns.mjs'

/** Most of a redacted Codex result that goes back in the block reason. */
const CODEX_MAX = 40000
const HELPER = 'secret'

/** `value` with every string in it redacted; the hits counted into `hits`. */
export function redactDeep(value, hits = [], depth = 0) {
  if (typeof value === 'string') {
    const r = redact(value)
    hits.push(...r.hits)
    return r.text
  }
  if (depth > 20 || !value || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map((v) => redactDeep(v, hits, depth + 1))
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactDeep(v, hits, depth + 1)]))
}

/** Codex: a result as one text (a string, a shell result's output/stdout/stderr, else JSON). */
function codexText(response) {
  if (typeof response === 'string') return response
  if (response && typeof response === 'object') {
    const str = (k) => (typeof response[k] === 'string' && response[k] ? response[k] : null)
    const whole = str('output') ?? str('aggregated_output') ?? str('formatted_output')
    if (whole) return whole
    const parts = [str('stdout'), str('stderr')].filter(Boolean)
    if (parts.length) return parts.join('\n')
  }
  return JSON.stringify(response ?? '')
}

/** The hook's answer for one event, or null (nothing to redact). */
export function decide(event, { harness = 'claude' } = {}) {
  const hits = []
  const codex = harness === 'codex'
  const out = codex ? redact(codexText(event.tool_response)) : null
  const updated = codex ? out.text : redactDeep(event.tool_response, hits)
  if (codex) hits.push(...out.hits)
  if (!hits.length) return null
  const total = hits.reduce((n, h) => n + h.count, 0)
  const classes = [...new Set(hits.map((h) => h.cls))].join(', ')
  if (codex) {
    const shown = updated.length > CODEX_MAX ? `${updated.slice(0, CODEX_MAX)}\n[… ${updated.length - CODEX_MAX} more characters withheld]` : updated
    return {
      decision: 'block',
      reason:
        `secret-guard: this ${event.tool_name} result held ${total} credential-shaped value(s) (${classes}). Codex can't ` +
        `redact a result in place, so this is the result with the values replaced. To check a credential, use ${HELPER}.\n\n${shown}`,
    }
  }
  return {
    hookSpecificOutput: {
      hookEventName: 'PostToolUse',
      updatedToolOutput: updated,
      ...(String(event.tool_name).startsWith('mcp__') ? { updatedMCPToolOutput: updated } : {}),
      additionalContext:
        `secret-guard redacted ${total} credential-shaped value(s) (${classes}) from this ${event.tool_name} result. ` +
        `To check whether a credential is valid, use ${HELPER}.`,
    },
    systemMessage: `secret-guard: redacted ${total} value(s) (${classes}) from ${event.tool_name} output.`,
  }
}

if (isMain(import.meta.url)) {
  try {
    const at = process.argv.indexOf('--harness')
    const harness = at > 1 && process.argv[at + 1] === 'codex' ? 'codex' : 'claude'
    const out = decide(JSON.parse(readFileSync(0, 'utf8')), { harness })
    if (out) process.stdout.write(JSON.stringify(out))
  } catch {}
  process.exit(0)
}
