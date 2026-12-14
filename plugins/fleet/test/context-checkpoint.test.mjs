import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  afterCompact,
  checkpointFile,
  compactInstructions,
  contextWindow,
  decide,
  lastUsage,
  thresholdTokens,
} from '../scripts/context-checkpoint.mjs'

const HOOK = fileURLToPath(new URL('../scripts/context-checkpoint.mjs', import.meta.url))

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
  it('defaults to 200k; FLEET_CHECKPOINT_TOKENS wins, then the legacy FLEET_HANDOFF_TOKENS; PCT is a share of the window', () => {
    assert.equal(thresholdTokens('claude-opus-5-5', {}), 200_000)
    assert.equal(thresholdTokens('claude-opus-5-5', { FLEET_CHECKPOINT_TOKENS: '150000' }), 150_000)
    assert.equal(thresholdTokens('claude-opus-5-5', { FLEET_HANDOFF_TOKENS: '180000' }), 180_000)
    assert.equal(
      thresholdTokens('claude-opus-5-5', {
        FLEET_CHECKPOINT_TOKENS: '0',
        FLEET_HANDOFF_TOKENS: '9',
      }),
      0,
    )
    assert.equal(thresholdTokens('claude-opus-5-5', { FLEET_HANDOFF_PCT: '40' }), 400_000)
    assert.equal(thresholdTokens('claude-haiku-5-5', { FLEET_CHECKPOINT_PCT: '40' }), 80_000)
  })
})

describe('lastUsage', () => {
  it('sums the last main-chain assistant usage and skips sidechains and partial lines', () => {
    const text = [
      '{"partial line',
      assistant('claude-opus-5-5', {
        input_tokens: 10,
        cache_read_input_tokens: 100,
        output_tokens: 5,
      }),
      JSON.stringify({ type: 'user', message: { content: 'hi' } }),
      assistant('claude-opus-5-5', {
        input_tokens: 2,
        cache_creation_input_tokens: 1000,
        cache_read_input_tokens: 400000,
        output_tokens: 300,
      }),
      assistant('claude-haiku-5-5', { input_tokens: 999999 }, { isSidechain: true }),
    ].join('\n')
    assert.deepEqual(lastUsage(text), { model: 'claude-opus-5-5', tokens: 401302 })
  })
  it('returns null without usage', () => assert.equal(lastUsage('{"type":"user"}\n'), null))
})

describe('decide', () => {
  const base = { tokens: 210_000, threshold: 200_000, alreadyNudged: false, stopHookActive: false }
  it('asks for a checkpoint at or over the threshold, once until the context drops again', () => {
    assert.equal(decide(base), 'checkpoint')
    assert.equal(decide({ ...base, tokens: 200_000 }), 'checkpoint')
    assert.equal(decide({ ...base, alreadyNudged: true }), 'none')
    // after a compaction the context is small again: re-arm for the next one
    assert.equal(decide({ ...base, tokens: 40_000, alreadyNudged: true }), 'rearm')
    assert.equal(decide({ ...base, tokens: 40_000 }), 'none')
  })
  it('never re-blocks an active stop hook; 0 disables', () => {
    assert.equal(decide({ ...base, stopHookActive: true }), 'none')
    assert.equal(decide({ ...base, threshold: 0 }), 'none')
  })
})

describe('checkpoint text', () => {
  it('names the park file for an agent on a brief and the handoff doc for anyone else', () => {
    assert.match(checkpointFile({ worker: true }), /\.fleet\/park\/<your name>\.md/)
    assert.equal(checkpointFile({ worker: false, branch: 'feat-x' }), '`docs/handoffs/feat-x.md`')
    assert.match(
      compactInstructions('F'),
      /question still waiting on the user[\s\S]*re-read after this: F/,
    )
    assert.match(afterCompact('F'), /just compacted.*re-read F/)
  })
})

describe('hook process', () => {
  function run(env, input, mode = 'stop') {
    return spawnSync(process.execPath, [HOOK, mode], {
      input: JSON.stringify(input),
      encoding: 'utf8',
      env: { PATH: process.env.PATH, CLAUDE_CONFIG_DIR: '/nonexistent-fleet-test', CODEX_HOME: '/nonexistent-fleet-test', ...env },
    })
  }
  const transcriptAt = (dir, tokens) => {
    const t = join(dir, 't.jsonl')
    writeFileSync(
      t,
      assistant('claude-opus-5-5', {
        input_tokens: 1,
        cache_read_input_tokens: tokens,
        output_tokens: 10,
      }) + '\n',
    )
    return t
  }
  it('blocks once with a checkpoint reason (never a new session), then re-arms after a compaction', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ctx-'))
    const env = { HERDR_ENV: '1', CLAUDE_PLUGIN_DATA: dir }
    const input = { session_id: 's1', transcript_path: transcriptAt(dir, 230000), cwd: dir }
    const out = JSON.parse(run(env, input).stdout)
    assert.equal(out.decision, 'block')
    assert.match(out.reason, /230k tokens \(checkpoint at 200k\).*docs\/handoffs\/<branch>\.md/)
    assert.match(out.reason, /Do not start a new session or pane/)
    assert.equal(run(env, input).stdout, '')
    transcriptAt(dir, 30000)
    assert.equal(run(env, input).stdout, '')
    transcriptAt(dir, 230000)
    assert.equal(JSON.parse(run(env, input).stdout).decision, 'block')
  })
  it('asks an agent on a brief (FLEET_ROLE=worker) for its park file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ctx-'))
    const r = run(
      { CLAUDE_PLUGIN_DATA: dir, FLEET_ROLE: 'worker' },
      { session_id: 's2', transcript_path: transcriptAt(dir, 230000) },
    )
    assert.match(JSON.parse(r.stdout).reason, /\.fleet\/park\/<your name>\.md/)
  })
  it('prints summary instructions on precompact and a re-read note on session', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ctx-'))
    assert.match(
      run({ FLEET_ROLE: 'worker' }, { cwd: dir }, 'precompact').stdout,
      /Keep in the summary/,
    )
    assert.match(run({ FLEET_ROLE: 'worker' }, { cwd: dir }, 'session').stdout, /just compacted/)
  })
  it('Codex: reads the last token_count event, and session mode skips a non-compact start', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ctx-'))
    const t = join(dir, 'rollout.jsonl')
    const tc = (input, output) =>
      JSON.stringify({
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            last_token_usage: {
              input_tokens: input,
              cached_input_tokens: input - 10,
              output_tokens: output,
            },
            model_context_window: 475000,
          },
        },
      })
    writeFileSync(
      t,
      [tc(1000, 10), JSON.stringify({ type: 'response_item', payload: {} }), tc(225000, 500)].join(
        '\n',
      ) + '\n',
    )
    assert.deepEqual(lastUsage(require_text(t)), {
      model: undefined,
      tokens: 225500,
      window: 475000,
    })
    const out = JSON.parse(
      run({ CLAUDE_PLUGIN_DATA: dir }, { session_id: 'c1', transcript_path: t, cwd: dir }).stdout,
    )
    assert.match(out.reason, /226k tokens/)
    assert.equal(run({}, { cwd: dir, source: 'startup' }, 'session').stdout, '')
    assert.match(run({}, { cwd: dir, source: 'compact' }, 'session').stdout, /just compacted/)
  })
  it('exits 0 silently on bad input', () => {
    const r = spawnSync(process.execPath, [HOOK], { input: 'not json', encoding: 'utf8' })
    assert.equal(r.status, 0)
    assert.equal(r.stdout, '')
  })
})

const require_text = (p) => readFileSync(p, 'utf8')

import { compactWindow, thresholdTokens as threshold2 } from '../scripts/context-checkpoint.mjs'

describe('checkpoint follows the compaction setting', () => {
  const files = (map) => (p) => map[p] ?? null
  it('reads Claude autoCompactWindow, local > project > user, env first', () => {
    const read = files({
      '/r/.claude/settings.json': '{"autoCompactWindow": 300000}',
      '/home/.claude/settings.json': '{"autoCompactWindow": 200000}',
    })
    assert.equal(compactWindow({ harness: 'claude', cwd: '/r', env: { CLAUDE_CONFIG_DIR: '/home/.claude' }, read }), 300000)
    assert.equal(compactWindow({ harness: 'claude', cwd: '/x', env: { CLAUDE_CONFIG_DIR: '/home/.claude' }, read }), 200000)
    assert.equal(compactWindow({ harness: 'claude', env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '150000', CLAUDE_CONFIG_DIR: '/home/.claude' }, read }), 150000)
    assert.equal(compactWindow({ harness: 'claude', env: { CLAUDE_CONFIG_DIR: '/none' }, read }), null)
  })
  it('reads Codex model_auto_compact_token_limit', () => {
    const read = files({ '/c/config.toml': 'model = "x"\nmodel_auto_compact_token_limit = 200000\n' })
    assert.equal(compactWindow({ harness: 'codex', env: { CODEX_HOME: '/c' }, read }), 200000)
  })
  it('checkpoints 40k under it; explicit env wins; unknown keeps the default', () => {
    assert.equal(threshold2('claude-opus-5-5', {}, 200000), 160000)
    assert.equal(threshold2('claude-opus-5-5', {}, 60000), 30000)
    assert.equal(threshold2('claude-opus-5-5', { FLEET_CHECKPOINT_TOKENS: '123' }, 200000), 123)
    assert.equal(threshold2('claude-opus-5-5', {}, null), 200000)
  })
})
