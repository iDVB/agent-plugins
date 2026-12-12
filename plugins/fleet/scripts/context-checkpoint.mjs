#!/usr/bin/env node
/**
 * Context checkpoints: every session compacts in place (Claude Code's own auto-compaction), none hands off.
 *
 * Three hook modes, one per argument:
 *  - `stop` (Stop): when the context reaches the checkpoint threshold (default 200k tokens, a little under the
 *    250k `autoCompactWindow` the fleet README recommends), block the stop once with a reason that asks the
 *    session to bring its checkpoint file up to date and then carry on. Re-arms after a compaction (the
 *    context drops under the threshold), so a long session checkpoints before every compaction.
 *  - `precompact` (PreCompact): print what the compaction summary must keep (branch, owned paths, PRs and
 *    run ids, decisions, open questions, the checkpoint file).
 *  - `session` (SessionStart, `source` compact): tell the compacted session to re-read its checkpoint.
 *
 * The checkpoint file: `.fleet/park/<name>.md` for an agent on a brief (FLEET_ROLE=worker), else
 * `docs/handoffs/<branch>.md`. `/handoff` (the handoff skill) is still there when the person asks for a fresh pane.
 *
 * Works in Claude Code and Codex (same hook events and fields). Hooks don't get the context size, so `stop` reads the last usage from
 * the transcript: Claude's last assistant usage (input + cache + output), or Codex's last `token_count` event.
 *
 * Env: FLEET_CHECKPOINT_TOKENS (default 200000; 0 disables; FLEET_HANDOFF_TOKENS is read as a fallback).
 * FLEET_CHECKPOINT_PCT / legacy FLEET_HANDOFF_PCT: a percent of the model's window, when no token count is
 * set (FLEET_CONTEXT_WINDOW overrides the window). State: ${CLAUDE_PLUGIN_DATA}/checkpoint/<session>.json.
 * Never fails the session: any error exits 0 silently.
 */
import { execFileSync } from 'node:child_process'
import {
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

export const DEFAULT_THRESHOLD_TOKENS = 200_000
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

const num = (v) => (v !== undefined && v !== '' && Number.isFinite(Number(v)) ? Number(v) : null)

/**
 * Threshold in tokens: FLEET_CHECKPOINT_TOKENS (or FLEET_HANDOFF_TOKENS), else a percent of the model's
 * window, else the default. 0 (or a negative number) disables.
 * @param {string | undefined} model @param {NodeJS.ProcessEnv} env
 */
export function thresholdTokens(model, env = process.env) {
  const tokens = num(env.FLEET_CHECKPOINT_TOKENS) ?? num(env.FLEET_HANDOFF_TOKENS)
  if (tokens !== null) return tokens
  const pct = num(env.FLEET_CHECKPOINT_PCT) ?? num(env.FLEET_HANDOFF_PCT)
  if (pct !== null) return Math.round((pct / 100) * contextWindow(model, env))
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
    // Codex rollout: {"type":"event_msg","payload":{"type":"token_count","info":{"last_token_usage":…}}}.
    // Its input_tokens already include the cached part.
    if (line.includes('"token_count"')) {
      let ev
      try {
        ev = JSON.parse(line)
      } catch {
        continue
      }
      const last = ev?.payload?.type === 'token_count' ? ev.payload.info?.last_token_usage : null
      const tokens = (last?.input_tokens ?? 0) + (last?.output_tokens ?? 0)
      if (tokens > 0)
        return { model: undefined, tokens, window: ev.payload.info?.model_context_window }
      continue
    }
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
 * @param {{ tokens: number, threshold: number, alreadyNudged: boolean, stopHookActive: boolean }} s
 * @returns {'none' | 'rearm' | 'checkpoint'}
 */
export function decide({ tokens, threshold, alreadyNudged, stopHookActive }) {
  if (threshold <= 0 || stopHookActive) return 'none'
  if (tokens < threshold) return alreadyNudged ? 'rearm' : 'none'
  return alreadyNudged ? 'none' : 'checkpoint'
}

/**
 * Where this session keeps its state.
 * @param {{ worker: boolean, branch?: string | null }} s
 */
export function checkpointFile({ worker, branch }) {
  if (worker) return "`.fleet/park/<your name>.md` (your brief's checkpoint)"
  return branch ? `\`docs/handoffs/${branch}.md\`` : '`docs/handoffs/<branch>.md`'
}

/** @param {{ tokens: number, threshold: number, file: string }} s */
export function checkpointReason({ tokens, threshold, file }) {
  return (
    `Checkpoint: this session's context is at ${k(tokens)} tokens (checkpoint at ${k(threshold)}); Claude Code ` +
    `will compact it in place soon. Bring ${file} up to date now: what you own, what is in flight (PRs, run ids, ` +
    'commands), decisions, next steps and any question waiting on the user (commit and push it if it is tracked). ' +
    'Then carry on with the task. Do not hand off or open a new pane: the session keeps its tab and name.'
  )
}

/** @param {string} file */
export function compactInstructions(file) {
  return [
    'Keep in the summary, exactly:',
    '- the branch, the worktree path and the paths this session owns (and what it must not touch)',
    '- open PRs, issue numbers, workflow run ids, background commands and anything still running',
    '- decisions made with the user, and every question still waiting on the user',
    '- agents this session coordinates (names and what each owns) or the coordinator it reports to',
    `- the checkpoint file to re-read after this: ${file}`,
  ].join('\n')
}

/** @param {string} file */
export function afterCompact(file) {
  return (
    `This session was just compacted. Before you continue, re-read ${file} ` +
    'and check it against the summary; the file wins where they disagree.'
  )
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

/** @param {string | undefined} cwd */
function branchOf(cwd) {
  try {
    return (
      execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
        cwd: cwd || process.cwd(),
        encoding: 'utf8',
        timeout: 2000,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim() || null
    )
  } catch {
    return null
  }
}

async function main(mode = process.argv[2] || 'stop') {
  let raw = ''
  for await (const chunk of process.stdin) raw += chunk
  const input = JSON.parse(raw || '{}')
  const worker = process.env.FLEET_ROLE === 'worker'
  const file = checkpointFile({ worker, branch: worker ? null : branchOf(input.cwd) })

  if (mode === 'precompact') {
    process.stdout.write(compactInstructions(file) + '\n')
    return
  }
  if (mode === 'session') {
    // Claude filters with the hook's `compact` matcher; Codex may run it on every start, so check `source`.
    if (input.source && input.source !== 'compact') return
    process.stdout.write(afterCompact(file) + '\n')
    return
  }

  if (!input.transcript_path || !existsSync(input.transcript_path)) return
  const usage = lastUsage(readTail(input.transcript_path))
  if (!usage) return
  const env =
    usage.window && !process.env.FLEET_CONTEXT_WINDOW
      ? { ...process.env, FLEET_CONTEXT_WINDOW: String(usage.window) }
      : process.env
  const threshold = thresholdTokens(usage.model, env)
  const { tokens } = usage

  const stateDir = join(
    process.env.CLAUDE_PLUGIN_DATA || join(tmpdir(), 'fleet-plugin'),
    'checkpoint',
  )
  const statePath = join(
    stateDir,
    `${String(input.session_id || 'unknown').replace(/[^\w.-]/g, '_')}.json`,
  )
  const action = decide({
    tokens,
    threshold,
    alreadyNudged: existsSync(statePath),
    stopHookActive: Boolean(input.stop_hook_active),
  })
  if (action === 'rearm') rmSync(statePath, { force: true })
  if (action !== 'checkpoint') return

  mkdirSync(stateDir, { recursive: true })
  writeFileSync(
    statePath,
    JSON.stringify({ tokens, threshold, at: new Date().toISOString() }) + '\n',
  )
  process.stdout.write(
    JSON.stringify({ decision: 'block', reason: checkpointReason({ tokens, threshold, file }) }),
  )
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch(() => process.exit(0))
}
