#!/usr/bin/env node
/**
 * Stop hook: auto-handoff when a session's context reaches the threshold (default 250k tokens).
 *
 * Hooks don't get the status line's `context_window`, so this reads the last assistant message's
 * usage from the transcript (input + cache creation + cache read + output tokens). At or over the
 * threshold, once per session, it blocks the stop with a reason telling Claude to run the `handoff`
 * skill. Outside Herdr (no sibling pane to hand off to) it only warns the user.
 *
 * Agents started on a brief run with `--autocompact <tokens>` and compact in place instead; they are
 * started with `--settings '{"env":{"FLEET_ROLE":"worker"}}'`, and this hook leaves them alone.
 *
 * Env: FLEET_HANDOFF_TOKENS (default 250000; 0 disables). FLEET_HANDOFF_PCT (legacy: a percent of the
 * model's window, used only when FLEET_HANDOFF_TOKENS is unset; FLEET_CONTEXT_WINDOW overrides the
 * window). FLEET_ROLE=worker skips the hook. State: ${CLAUDE_PLUGIN_DATA}/handoff/<session>.json so
 * it nudges once per session.
 * Never fails the session: any error exits 0 silently.
 */
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

export const DEFAULT_THRESHOLD_TOKENS = 250_000
const MILLION = 1_000_000
const DEFAULT_WINDOW = 200_000
/** Models whose Claude Code context window is 1M tokens by default. */
const ONE_MILLION_MODELS = [/^claude-(opus|sonnet)-5/, /^claude-fable-5/]

/** @param {string | undefined} model @param {NodeJS.ProcessEnv} env */
export function contextWindow(model, env = process.env) {
  const override = Number(env.FLEET_CONTEXT_WINDOW)
  if (Number.isFinite(override) && override > 0) return override
  if (!model) return DEFAULT_WINDOW
  if (/\[1m\]/i.test(model) || ONE_MILLION_MODELS.some((re) => re.test(model))) return MILLION
  return DEFAULT_WINDOW
}

/**
 * Threshold in tokens: FLEET_HANDOFF_TOKENS, else FLEET_HANDOFF_PCT of the model's window, else the
 * default. 0 (or a negative number) disables.
 * @param {string | undefined} model @param {NodeJS.ProcessEnv} env
 */
export function thresholdTokens(model, env = process.env) {
  const tokens = env.FLEET_HANDOFF_TOKENS
  if (tokens !== undefined && tokens !== '' && Number.isFinite(Number(tokens))) return Number(tokens)
  const pct = env.FLEET_HANDOFF_PCT
  if (pct !== undefined && pct !== '' && Number.isFinite(Number(pct))) {
    return Math.round((Number(pct) / 100) * contextWindow(model, env))
  }
  return DEFAULT_THRESHOLD_TOKENS
}

/** @param {number} n */
const k = (n) => `${Math.round(n / 1000)}k`

/**
 * Last main-chain assistant usage in a transcript tail (JSONL).
 * @param {string} text
 * @returns {{ model?: string, tokens: number } | null}
 */
export function lastUsage(text) {
  const lines = text.split('\n')
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]
    if (!line.includes('"assistant"') || !line.includes('"usage"')) continue
    let entry
    try {
      entry = JSON.parse(line)
    } catch {
      continue // first line of a tail read can be partial
    }
    if (entry?.type !== 'assistant' || entry.isSidechain) continue
    const usage = entry.message?.usage
    if (!usage) continue
    const tokens =
      (usage.input_tokens ?? 0) +
      (usage.cache_creation_input_tokens ?? 0) +
      (usage.cache_read_input_tokens ?? 0) +
      (usage.output_tokens ?? 0)
    if (tokens > 0) return { model: entry.message?.model, tokens }
  }
  return null
}

/**
 * @param {{ tokens: number, threshold: number, alreadyNudged: boolean, inHerdr: boolean, stopHookActive: boolean, worker?: boolean }} s
 * @returns {'none' | 'handoff' | 'warn'}
 */
export function decide({ tokens, threshold, alreadyNudged, inHerdr, stopHookActive, worker = false }) {
  if (worker || threshold <= 0 || stopHookActive || alreadyNudged || tokens < threshold) return 'none'
  return inHerdr ? 'handoff' : 'warn'
}

/** Read up to the last `bytes` of a file. @param {string} path */
function readTail(path, bytes = 4_000_000) {
  const fd = openSync(path, 'r')
  try {
    const { size } = fstatSync(fd)
    const length = Math.min(size, bytes)
    const buffer = Buffer.alloc(length)
    readSync(fd, buffer, 0, length, size - length)
    return buffer.toString('utf8')
  } finally {
    closeSync(fd)
  }
}

async function main() {
  let raw = ''
  for await (const chunk of process.stdin) raw += chunk
  const input = JSON.parse(raw || '{}')
  if (process.env.FLEET_ROLE === 'worker') return
  if (!input.transcript_path || !existsSync(input.transcript_path)) return

  const usage = lastUsage(readTail(input.transcript_path))
  if (!usage) return
  const threshold = thresholdTokens(usage.model)
  const { tokens } = usage

  const stateDir = join(process.env.CLAUDE_PLUGIN_DATA || join(tmpdir(), 'fleet-plugin'), 'handoff')
  const statePath = join(stateDir, `${String(input.session_id || 'unknown').replace(/[^\w.-]/g, '_')}.json`)
  const action = decide({
    tokens,
    threshold,
    alreadyNudged: existsSync(statePath),
    inHerdr: process.env.HERDR_ENV === '1',
    stopHookActive: Boolean(input.stop_hook_active),
  })
  if (action === 'none') return

  mkdirSync(stateDir, { recursive: true })
  writeFileSync(statePath, JSON.stringify({ tokens, threshold, at: new Date().toISOString() }) + '\n')

  if (action === 'warn') {
    process.stdout.write(
      JSON.stringify({
        systemMessage: `Context is at ${k(tokens)} tokens (≥${k(threshold)}). Start a fresh session soon (run /handoff inside Herdr).`,
      }),
    )
    return
  }
  process.stdout.write(
    JSON.stringify({
      decision: 'block',
      reason:
        `Auto-handoff: this session's context is at ${k(tokens)} tokens (threshold ${k(threshold)}). ` +
        'Finish or park the current step at a safe point, then run the `handoff` skill now. ' +
        'Record any question still waiting on the user in the handoff document.',
    }),
  )
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch(() => process.exit(0))
}
