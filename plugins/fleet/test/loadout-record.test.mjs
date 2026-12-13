import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

import { FIRST_SCAN_MAX, METRICS_FILE, TOOLS_WAIT, freshState, readMetrics, recordStop, report, scanLines } from '../scripts/loadout-record.mjs'

const HOOK = fileURLToPath(new URL('../scripts/context-checkpoint.mjs', import.meta.url))
const J = (o) => JSON.stringify(o) + '\n'

// ---- fake Claude transcript lines ----
const asst = (usage, extra = {}) =>
  J({ type: 'assistant', timestamp: '2026-12-13T10:00:00Z', version: '9.9.9', message: { model: 'claude-opus-5-5', usage }, ...extra })
const u = (write, read = 0) => ({ input_tokens: 2, cache_creation_input_tokens: write, cache_read_input_tokens: read, output_tokens: 50 })
const snapshot = (names) => J({ type: 'attachment', attachment: { type: 'prompt_snapshot', ...(names ? { tools: names.map((name) => ({ name, description: 'x', schema: {} })) } : {}) } })
const boundary = (postTokens) => J({ type: 'system', subtype: 'compact_boundary', compactMetadata: { postTokens } })
const user = J({ type: 'user', message: { role: 'user', content: 'hi' } })

// ---- fake Codex rollout lines ----
const meta = J({ type: 'session_meta', payload: { cli_version: '0.9.0' } })
const ctx = J({ type: 'turn_context', payload: { model: 'gpt-x' } })
const tc = (input, cached = 0) => J({ type: 'event_msg', timestamp: '2026-12-13T10:00:00Z', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: 5 } } } })

/** A fleet tree (`.git` + `.fleet`) with a transcript file and a plugin-data dir. */
function tree({ fleet = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'lrec-'))
  const cwd = join(root, 'repo')
  mkdirSync(join(cwd, '.git'), { recursive: true })
  if (fleet) mkdirSync(join(cwd, '.fleet'))
  const transcript = join(root, 't.jsonl')
  writeFileSync(transcript, '')
  const env = { CLAUDE_PLUGIN_DATA: join(root, 'data'), FLEET_LOADOUT: 'base', FLEET_ROLE: 'worker', FLEET_AGENT_NAME: 'a1' }
  const input = { session_id: 's1', transcript_path: transcript, cwd }
  const rows = () => readMetrics(join(cwd, METRICS_FILE))
  return { root, cwd, transcript, env, input, rows }
}

describe('scanLines (Claude)', () => {
  it('takes the first main-chain turn, waits for the tool snapshot, and the first turn after each compaction', () => {
    const s = freshState()
    const text =
      snapshot() + // the first snapshot has no tools
      user +
      asst(u(29000, 0), { isSidechain: true }) + // a subagent: never the session's first turn
      asst(u(10000, 10000)) +
      asst(u(1000, 20000)) +
      snapshot(['Bash', 'Read', 'Edit']) +
      asst(u(500, 21000)) +
      boundary(30000) +
      user +
      asst(u(40000, 10000)) +
      snapshot(['Bash', 'Read'])
    const rows = scanLines(text, s)
    assert.equal(rows.length, 2)
    assert.deepEqual(
      rows.map((r) => [r.turn, r.tokens, r.tools, r.compaction, r.summary]),
      [
        ['first', 20002, 3, undefined, undefined],
        ['compact', 50002, 2, 1, 30000],
      ],
    )
    assert.deepEqual(rows[0].toolNames, ['Bash', 'Read', 'Edit'])
    assert.equal(rows[0].model, 'claude-opus-5-5')
    assert.equal(rows[0].version, '9.9.9')
    assert.equal(s.awaiting, null)
  })

  it('gives up waiting for tools after a few turns, and a compaction flushes a waiting row', () => {
    const s = freshState()
    let rows = scanLines(asst(u(100)) + asst(u(1)).repeat(TOOLS_WAIT - 1), s)
    assert.equal(rows.length, 0, 'still waiting')
    rows = scanLines(asst(u(1)), s)
    assert.equal(rows.length, 1)
    assert.equal(rows[0].tools, undefined)
    const s2 = freshState()
    rows = scanLines(asst(u(100)) + boundary(5) + asst(u(200)), s2)
    assert.deepEqual(rows.map((r) => r.turn), ['first'])
    assert.equal(s2.pending.turn, 'compact')
  })
})

describe('scanLines (Codex)', () => {
  it('reads the first token_count of the session and after a compaction (counted once)', () => {
    const s = freshState()
    const text =
      meta + ctx + tc(25000) + tc(26000, 25000) + J({ type: 'compacted', payload: { message: 'sum' } }) +
      J({ type: 'event_msg', payload: { type: 'context_compacted' } }) + tc(31000, 20000) + tc(32000)
    const rows = scanLines(text, s)
    assert.deepEqual(
      rows.map((r) => [r.harness, r.turn, r.tokens, r.input, r.cacheRead, r.compaction, r.model, r.version]),
      [
        ['codex', 'first', 25000, 25000, 0, undefined, 'gpt-x', '0.9.0'],
        ['codex', 'compact', 31000, 11000, 20000, 1, 'gpt-x', '0.9.0'],
      ],
    )
  })
})

describe('recordStop', () => {
  it('appends one passive row per segment across Stops, keyed by FLEET_LOADOUT, reading only new complete lines', () => {
    const t = tree()
    appendFileSync(t.transcript, user + asst(u(10000, 10000)) + snapshot(['Bash']))
    // a partial line at the end waits for the next Stop
    appendFileSync(t.transcript, asst(u(1, 1)).slice(0, 20))
    assert.equal(recordStop(t.input, { env: t.env }).length, 1)
    const [row] = t.rows()
    assert.equal(row.kind, 'passive')
    assert.equal(row.turn, 'first')
    assert.equal(row.loadout, 'base')
    assert.equal(row.tree, 'repo')
    assert.equal(row.role, 'worker')
    assert.equal(row.agent, 'a1')
    assert.equal(row.session, 's1')
    assert.equal(row.tokens, 20002)
    assert.equal(row.tools, 1)
    assert.equal(recordStop(t.input, { env: t.env }).length, 0, 'nothing new')
    appendFileSync(t.transcript, '"x"}\n' + boundary(9000) + asst(u(30000)) + snapshot(['Bash']))
    recordStop(t.input, { env: t.env })
    assert.deepEqual(t.rows().map((r) => r.turn), ['first', 'compact'])
  })

  it('writes nothing outside a fleet tree, with FLEET_LOADOUT_RECORD=0, or without a transcript', () => {
    const t = tree({ fleet: false })
    appendFileSync(t.transcript, asst(u(100)) + snapshot(['Bash']))
    assert.deepEqual(recordStop(t.input, { env: t.env }), [])
    assert.equal(existsSync(join(t.cwd, '.fleet')), false)
    const t2 = tree()
    appendFileSync(t2.transcript, asst(u(100)) + snapshot(['Bash']))
    assert.deepEqual(recordStop(t2.input, { env: { ...t2.env, FLEET_LOADOUT_RECORD: '0' } }), [])
    assert.deepEqual(recordStop({ ...t2.input, transcript_path: join(t2.root, 'none.jsonl') }, { env: t2.env }), [])
    assert.deepEqual(t2.rows(), [])
  })

  it('an unbound session is keyed "none"; a huge first scan skips ahead to the next compaction', () => {
    const t = tree()
    appendFileSync(t.transcript, asst(u(100)) + snapshot(['Bash']))
    const { FLEET_LOADOUT, ...env } = t.env
    assert.equal(recordStop(t.input, { env })[0].loadout, 'none')
    const t2 = tree()
    appendFileSync(t2.transcript, asst(u(100)) + snapshot(['Bash']) + 'x'.repeat(FIRST_SCAN_MAX) + '\n')
    assert.deepEqual(recordStop(t2.input, { env: t2.env }), [])
    appendFileSync(t2.transcript, boundary(1) + asst(u(500)) + snapshot(['Bash']))
    assert.deepEqual(recordStop(t2.input, { env: t2.env }).map((r) => r.turn), ['compact'])
  })

  it('runs from the checkpoint Stop hook and prints nothing under the threshold', () => {
    const t = tree()
    appendFileSync(t.transcript, asst(u(10000)) + snapshot(['Bash']))
    const r = spawnSync(process.execPath, [HOOK, 'stop'], {
      input: JSON.stringify(t.input),
      encoding: 'utf8',
      env: { PATH: process.env.PATH, CLAUDE_CONFIG_DIR: '/nonexistent-fleet-test', CODEX_HOME: '/nonexistent-fleet-test', ...t.env },
    })
    assert.equal(r.status, 0)
    assert.equal(r.stdout, '')
    assert.equal(r.stderr, '')
    assert.deepEqual(t.rows().map((x) => [x.kind, x.turn, x.tokens]), [['passive', 'first', 10002]])
  })
})

describe('report', () => {
  const row = (loadout, kind, tokens, date, extra = {}) => ({ loadout, kind, tokens, date, harness: 'claude', ...extra })
  it('compares the last probe with the one before, and passive medians by window; flags >5% and the base budget', () => {
    const rows = [
      row('base', 'composition', 14000, '2026-12-01'),
      row('base', 'real', 18000, '2026-12-01'),
      row('base', 'real', 18500, '2026-12-02'),
      ...[20000, 21000, 19000, 30000].map((t, i) => row('base', 'passive', t, `2026-12-0${i + 1}`, { turn: 'first' })),
      ...[50000, 52000].map((t, i) => row('base', 'passive', t, `2026-12-0${i + 1}`, { turn: 'compact' })),
      row('dev', 'real', 25000, '2026-12-01'),
      row('dev', 'real', 27000, '2026-12-02'),
      row('dev', 'passive', 26000, '2026-12-02', { turn: 'first', harness: 'codex' }),
    ]
    const r = report(rows, { budget: 19000 })
    assert.deepEqual(r.lines, [
      'base · after compaction: 50.0k → 52.0k (+4.0%) · 2 sessions',
      'base · first turn: 20.5k → 24.5k (+19.5%) · 4 sessions ⚠ regression over 5%',
      'base · real: 18.0k → 18.5k (+2.8%) · 2 runs',
      'dev · real: 25.0k → 27.0k (+8.0%) · 2 runs ⚠ regression over 5%',
      'dev (codex) · first turn: — → 26.0k · 1 session',
    ])
    assert.equal(r.flagged, 2)
    const probeOver = report([row('base', 'real', 19500, '2026-12-01'), row('base', 'passive', 30000, '2026-12-01', { turn: 'first' })], { budget: 19000 })
    assert.deepEqual(probeOver.lines, ['base · first turn: — → 30.0k · 1 session', 'base · real: — → 19.5k · 1 run ⚠ over the base budget 19.0k'])
    assert.deepEqual(report(rows, { budget: 19000, loadouts: ['dev'] }).lines.length, 2)
    assert.deepEqual(report([], {}).lines, ['no real or passive rows yet'])
  })
})
