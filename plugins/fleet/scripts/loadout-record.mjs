#!/usr/bin/env node
/**
 * Passive loadout recorder (#241): the real first-turn input of every session, and of the first turn after every
 * compaction, keyed by FLEET_LOADOUT, appended to `.fleet/metrics/loadouts.jsonl` (kind `passive`). No model call:
 * it reads what the transcript already holds. `context-checkpoint.mjs stop` calls `recordStop` on every Stop
 * (Claude Code and Codex); a failure here never reaches the session.
 *
 * Claude transcript: a segment starts at the top of the file and at each `compact_boundary` system entry; its first
 * main-chain assistant usage (input + cache write + cache read) is the row. The tool list comes from the latest
 * `prompt_snapshot` attachment (interactive sessions carry tools a headless probe misses).
 * Codex rollout: a segment starts at the top and at each `compacted` item (or `context_compacted` event); its first
 * `token_count` event's `last_token_usage` is the row (Codex's input_tokens already include the cached part).
 *
 * Cost per Stop: one small state file plus the transcript bytes added since the last Stop. The state lives in
 * ${CLAUDE_PLUGIN_DATA}/loadout-record/<session>.json. Rows are written only in a tree that already has `.fleet/`
 * (a fleet-managed worktree), never elsewhere. FLEET_LOADOUT_RECORD=0 turns it off.
 */
import {
  appendFileSync,
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'

export const METRICS_FILE = join('.fleet', 'metrics', 'loadouts.jsonl')
/** A first scan larger than this (the recorder arrived mid-session) skips ahead instead of reading it all. */
export const FIRST_SCAN_MAX = 16 * 1024 * 1024

/** A fresh scan state: at the top of a transcript, waiting for the first turn. */
export const freshState = () => ({ offset: 0, awaiting: 'first', compactions: 0, summary: null, tools: null, model: null, version: null, pending: null, waited: 0 })
/** A Claude row waits this many main-chain assistant entries for the tool list (the snapshot that names the tools
 * is written after the first answer), then goes out with the last known list or none. */
export const TOOLS_WAIT = 5

const withTools = (row, tools) => (tools ? { ...row, tools: tools.length, toolNames: tools } : row)

const usageTotal = (u) => (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0)

/**
 * Scan complete JSONL lines, carrying the state across calls; returns the first-turn rows found.
 * @param {string} text complete lines only
 * @param {ReturnType<typeof freshState>} state mutated
 */
export function scanLines(text, state) {
  const found = []
  const flush = () => {
    if (state.pending) found.push(withTools(state.pending, state.tools))
    state.pending = null
    state.waited = 0
  }
  for (const line of text.split('\n')) {
    if (!line) continue
    // Cheap filters first: only a few line kinds matter.
    const claudeAssistant = line.includes('"assistant"') && line.includes('"usage"')
    const interesting =
      claudeAssistant ||
      line.includes('"compact_boundary"') ||
      line.includes('"prompt_snapshot"') ||
      line.includes('"token_count"') ||
      line.includes('"compacted"') ||
      line.includes('"context_compacted"') ||
      line.includes('"session_meta"') ||
      line.includes('"turn_context"')
    if (!interesting) continue
    let e
    try {
      e = JSON.parse(line)
    } catch {
      continue
    }
    if (!e || typeof e !== 'object') continue
    // Claude Code
    if (e.type === 'system' && e.subtype === 'compact_boundary' && !e.isSidechain) {
      flush()
      state.compactions += 1
      state.awaiting = 'compact'
      state.summary = e.compactMetadata?.postTokens ?? null
      continue
    }
    if (e.type === 'attachment' && e.attachment?.type === 'prompt_snapshot' && !e.isSidechain) {
      if (Array.isArray(e.attachment.tools) && e.attachment.tools.length)
        state.tools = e.attachment.tools.map((t) => t?.name).filter(Boolean)
      if (state.pending && state.tools.length) flush()
      continue
    }
    if (e.type === 'assistant' && !e.isSidechain && e.message?.usage) {
      if (e.version) state.version = e.version
      if (state.pending && ++state.waited >= TOOLS_WAIT) flush()
      if (!state.awaiting) continue
      const u = e.message.usage
      const tokens = usageTotal(u)
      if (tokens <= 0) continue
      state.pending = {
        harness: 'claude',
        date: e.timestamp ?? null,
        version: e.version ?? state.version,
        model: e.message.model ?? null,
        turn: state.awaiting,
        tokens,
        input: u.input_tokens ?? 0,
        cacheWrite: u.cache_creation_input_tokens ?? 0,
        cacheRead: u.cache_read_input_tokens ?? 0,
        ...(state.awaiting === 'compact' ? { compaction: state.compactions, summary: state.summary } : {}),
      }
      state.waited = 0
      state.awaiting = null
      continue
    }
    // Codex
    const p = e.payload
    if (e.type === 'session_meta') {
      state.version = p?.cli_version ?? state.version
      continue
    }
    if (e.type === 'turn_context') {
      state.model = p?.model ?? state.model
      continue
    }
    if (e.type === 'compacted' || (e.type === 'event_msg' && p?.type === 'context_compacted')) {
      // A compaction writes both; count it once.
      if (state.awaiting !== 'compact') state.compactions += 1
      state.awaiting = 'compact'
      state.summary = null
      continue
    }
    if (e.type === 'event_msg' && p?.type === 'token_count') {
      const last = p.info?.last_token_usage
      if (!state.awaiting || !last) continue
      const tokens = last.input_tokens ?? 0
      if (tokens <= 0) continue
      const cached = last.cached_input_tokens ?? 0
      found.push({
        harness: 'codex',
        date: e.timestamp ?? null,
        version: state.version,
        model: state.model,
        turn: state.awaiting,
        tokens,
        input: tokens - cached - (last.cache_write_input_tokens ?? 0),
        cacheWrite: last.cache_write_input_tokens ?? 0,
        cacheRead: cached,
        ...(state.awaiting === 'compact' ? { compaction: state.compactions } : {}),
      })
      state.awaiting = null
    }
  }
  return found
}

/** The worktree (or repo) root at or above `start`: the nearest folder holding `.git`. */
export function treeRoot(start) {
  let dir = resolve(start)
  for (let i = 0; i < 40; i++) {
    if (existsSync(join(dir, '.git'))) return dir
    const up = dirname(dir)
    if (up === dir) return null
    dir = up
  }
  return null
}

const readJson = (p) => {
  try {
    return JSON.parse(readFileSync(p, 'utf8'))
  } catch {
    return null
  }
}

/**
 * The Stop-hook entry: scan what the transcript added since the last Stop and append any first-turn rows.
 * @param {{ transcript_path?: string, session_id?: string, cwd?: string }} input the hook's stdin
 * @param {{ env?: NodeJS.ProcessEnv, now?: () => string }} [o]
 * @returns {object[]} the rows written
 */
export function recordStop(input, { env = process.env, now = () => new Date().toISOString() } = {}) {
  if (env.FLEET_LOADOUT_RECORD === '0') return []
  const path = input?.transcript_path
  if (!path || !existsSync(path)) return []
  const root = treeRoot(input.cwd || process.cwd())
  if (!root || !existsSync(join(root, '.fleet'))) return []

  const stateDir = join(env.CLAUDE_PLUGIN_DATA || join(tmpdir(), 'fleet-plugin'), 'loadout-record')
  const statePath = join(stateDir, `${String(input.session_id || basename(path)).replace(/[^\w.-]/g, '_')}.json`)
  const state = { ...freshState(), ...(readJson(statePath) ?? {}) }

  const fd = openSync(path, 'r')
  let text = ''
  let size
  try {
    size = fstatSync(fd).size
    if (size < state.offset) Object.assign(state, freshState()) // rewritten transcript: start over
    if (state.offset === 0 && size > FIRST_SCAN_MAX) {
      // Arrived mid-session: the first turn is long gone; skip to the tail and wait for the next compaction.
      state.awaiting = null
      state.offset = size
    }
    const length = size - state.offset
    if (length > 0) {
      const buf = Buffer.alloc(length)
      readSync(fd, buf, 0, length, state.offset)
      const end = buf.lastIndexOf(0x0a) // complete lines only; a partial last line waits for the next Stop
      if (end >= 0) {
        text = buf.subarray(0, end + 1).toString('utf8')
        state.offset += end + 1
      }
    }
  } finally {
    closeSync(fd)
  }

  const found = text ? scanLines(text, state) : []
  mkdirSync(stateDir, { recursive: true })
  writeFileSync(statePath, JSON.stringify(state) + '\n')
  if (!found.length) return []

  const base = {
    loadout: env.FLEET_LOADOUT || 'none',
    tree: basename(root),
    kind: 'passive',
    session: input.session_id ?? null,
    ...(env.FLEET_ROLE ? { role: env.FLEET_ROLE } : {}),
    ...(env.FLEET_AGENT_NAME ? { agent: env.FLEET_AGENT_NAME } : {}),
  }
  const rows = found.map(({ date, harness, ...rest }) => ({ date: date ?? now(), harness, ...base, ...rest }))
  const file = join(root, METRICS_FILE)
  mkdirSync(dirname(file), { recursive: true })
  appendFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n')
  return rows
}

// ---------- measure --report ----------

const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b)
  const m = s.length >> 1
  return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2)
}
const fmtK = (n) => (n == null ? '—' : `${(n / 1000).toFixed(1)}k`)

/** The series a row belongs to, or null (composition rows don't count: /context totals don't move with skills). */
export function seriesOf(row) {
  if (row.kind === 'real') return 'real'
  if (row.kind === 'passive') return row.turn === 'compact' ? 'after compaction' : 'first turn'
  return null
}

/**
 * Before/after per loadout and series. Probes (`real`) compare the last run with the one before; passive rows vary
 * with the first prompt, so they compare the median of the last window (up to 5 sessions) with the window before.
 * Flags a rise over 5%, and a bare-base probe over the base budget (passive rows include the opening prompt,
 * which varies by agent, so they get the 5% check only).
 * @param {object[]} rows metrics rows, any order
 * @param {{ budget?: number, loadouts?: string[], threshold?: number }} [o]
 * @returns {{ lines: string[], flagged: number }}
 */
export function report(rows, { budget, loadouts = [], threshold = 0.05 } = {}) {
  const groups = new Map()
  for (const r of rows) {
    const series = seriesOf(r)
    if (!series || !Number.isFinite(r.tokens) || !r.loadout) continue
    if (loadouts.length && !loadouts.includes(r.loadout)) continue
    const key = `${r.loadout}\t${r.harness ?? 'claude'}\t${series}`
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(r)
  }
  const lines = []
  let flagged = 0
  for (const key of [...groups.keys()].sort()) {
    const [loadout, harness, series] = key.split('\t')
    const g = groups.get(key).sort((a, b) => String(a.date).localeCompare(String(b.date)))
    const n = g.length
    const w = series === 'real' ? 1 : Math.max(1, Math.min(5, Math.floor(n / 2)))
    const after = median(g.slice(-w).map((r) => r.tokens))
    const before = n > w ? median(g.slice(-2 * w, -w).map((r) => r.tokens)) : null
    const label = `${loadout}${harness === 'claude' ? '' : ` (${harness})`} · ${series}`
    const count = series === 'real' ? `${n} run${n === 1 ? '' : 's'}` : `${n} session${n === 1 ? '' : 's'}`
    let text = `${label}: ${fmtK(before)} → ${fmtK(after)}`
    if (before) text += ` (${after >= before ? '+' : ''}${(((after - before) / before) * 100).toFixed(1)}%)`
    text += ` · ${count}`
    const flags = []
    if (before && after > before * (1 + threshold)) flags.push(`regression over ${Math.round(threshold * 100)}%`)
    if (budget && loadout === 'base' && series === 'real' && after > budget) flags.push(`over the base budget ${fmtK(budget)}`)
    if (flags.length) {
      text += ` ⚠ ${flags.join('; ')}`
      flagged++
    }
    lines.push(text)
  }
  if (!lines.length) lines.push('no real or passive rows yet')
  return { lines, flagged }
}

/** Read a metrics file into rows (bad lines skipped). @param {string} file */
export function readMetrics(file) {
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    return []
  }
  const rows = []
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    try {
      rows.push(JSON.parse(line))
    } catch {}
  }
  return rows
}
