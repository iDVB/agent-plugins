import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

import { contextWindow, decide, lastUsage, thresholdTokens } from '../scripts/context-handoff.mjs'

const HOOK = fileURLToPath(new URL('../scripts/context-handoff.mjs', import.meta.url))

const assistant = (model, usage, extra = {}) =>
  JSON.stringify({ type: 'assistant', message: { model, usage }, ...extra })

describe('contextWindow', () => {
  it('maps 5.x Opus/Sonnet/Fable and [1m] models to 1M, others to 200k; env overrides', () => {
    assert.equal(contextWindow('claude-opus-5-5', {}), 1_000_000)
    assert.equal(contextWindow('claude-sonnet-5-5', {}), 1_000_000)
    assert.equal(contextWindow('claude-sonnet-4-5[1m]', {}), 1_000_000)
    assert.equal(contextWindow('claude-haiku-5-5', {}), 200_000)
    assert.equal(contextWindow(undefined, {}), 200_000)
    assert.equal(contextWindow('claude-opus-5-5', { FLEET_CONTEXT_WINDOW: '400000' }), 400_000)
  })
})

describe('thresholdTokens', () => {
  it('defaults to 250k; FLEET_HANDOFF_TOKENS wins; legacy FLEET_HANDOFF_PCT is a share of the window', () => {
    assert.equal(thresholdTokens('claude-opus-5-5', {}), 250_000)
    assert.equal(thresholdTokens('claude-opus-5-5', { FLEET_HANDOFF_TOKENS: '150000' }), 150_000)
    assert.equal(thresholdTokens('claude-opus-5-5', { FLEET_HANDOFF_TOKENS: '0' }), 0)
    assert.equal(thresholdTokens('claude-opus-5-5', { FLEET_HANDOFF_PCT: '40' }), 400_000)
    assert.equal(thresholdTokens('claude-haiku-5-5', { FLEET_HANDOFF_PCT: '40' }), 80_000)
    assert.equal(thresholdTokens('claude-opus-5-5', { FLEET_HANDOFF_TOKENS: '200000', FLEET_HANDOFF_PCT: '10' }), 200_000)
  })
})

describe('lastUsage', () => {
  it('sums the last main-chain assistant usage and skips sidechains and partial lines', () => {
    const text = [
      '{"partial line',
      assistant('claude-opus-5-5', { input_tokens: 10, cache_read_input_tokens: 100, output_tokens: 5 }),
      JSON.stringify({ type: 'user', message: { content: 'hi' } }),
      assistant('claude-opus-5-5', { input_tokens: 2, cache_creation_input_tokens: 1000, cache_read_input_tokens: 400000, output_tokens: 300 }),
      assistant('claude-haiku-5-5', { input_tokens: 999999 }, { isSidechain: true }),
    ].join('\n')
    assert.deepEqual(lastUsage(text), { model: 'claude-opus-5-5', tokens: 401302 })
  })
  it('returns null without usage', () => assert.equal(lastUsage('{"type":"user"}\n'), null))
})

describe('decide', () => {
  const base = { tokens: 260_000, threshold: 250_000, alreadyNudged: false, inHerdr: true, stopHookActive: false }
  it('hands off in Herdr at or over the threshold, once', () => {
    assert.equal(decide(base), 'handoff')
    assert.equal(decide({ ...base, tokens: 250_000 }), 'handoff')
    assert.equal(decide({ ...base, alreadyNudged: true }), 'none')
  })
  it('leaves workers alone (they compact in place)', () => {
    assert.equal(decide({ ...base, worker: true }), 'none')
    assert.equal(decide({ ...base, worker: true, inHerdr: false }), 'none')
  })
  it('only warns outside Herdr; never re-blocks an active stop hook; 0 disables', () => {
    assert.equal(decide({ ...base, inHerdr: false }), 'warn')
    assert.equal(decide({ ...base, stopHookActive: true }), 'none')
    assert.equal(decide({ ...base, threshold: 0 }), 'none')
    assert.equal(decide({ ...base, tokens: 249_999 }), 'none')
  })
})

describe('hook process', () => {
  function run(env, input) {
    return spawnSync(process.execPath, [HOOK], { input: JSON.stringify(input), encoding: 'utf8', env: { PATH: process.env.PATH, ...env } })
  }
  it('blocks once with a handoff reason, then stays quiet for the same session', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ctx-'))
    const transcript = join(dir, 't.jsonl')
    writeFileSync(transcript, assistant('claude-opus-5-5', { input_tokens: 1, cache_read_input_tokens: 450000, output_tokens: 10 }) + '\n')
    const env = { HERDR_ENV: '1', CLAUDE_PLUGIN_DATA: dir }
    const first = run(env, { session_id: 's1', transcript_path: transcript })
    assert.equal(first.status, 0)
    const out = JSON.parse(first.stdout)
    assert.equal(out.decision, 'block')
    assert.match(out.reason, /450k tokens \(threshold 250k\).*handoff/)
    assert.equal(run(env, { session_id: 's1', transcript_path: transcript }).stdout, '')
  })
  it('stays quiet for a worker (FLEET_ROLE=worker) over the threshold', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ctx-'))
    const transcript = join(dir, 't.jsonl')
    writeFileSync(transcript, assistant('claude-opus-5-5', { input_tokens: 1, cache_read_input_tokens: 450000, output_tokens: 10 }) + '\n')
    const r = run({ HERDR_ENV: '1', CLAUDE_PLUGIN_DATA: dir, FLEET_ROLE: 'worker' }, { session_id: 's2', transcript_path: transcript })
    assert.equal(r.status, 0)
    assert.equal(r.stdout, '')
  })
  it('exits 0 silently on bad input', () => {
    const r = spawnSync(process.execPath, [HOOK], { input: 'not json', encoding: 'utf8' })
    assert.equal(r.status, 0)
    assert.equal(r.stdout, '')
  })
})
