import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

import { decide } from '../scripts/herdr-subagent-guard.mjs'
import { guardList, loadFleetConfig } from '../scripts/lib/config.mjs'

const HOOK = fileURLToPath(new URL('../scripts/herdr-subagent-guard.mjs', import.meta.url))
const inHerdr = { HERDR_ENV: '1' }

describe('decide', () => {
  it('denies Agent and Task inside Herdr', () => {
    assert.equal(decide({ toolName: 'Agent', toolInput: { subagent_type: 'general-purpose' }, env: inHerdr }), 'deny')
    assert.equal(decide({ toolName: 'Agent', toolInput: {}, env: inHerdr }), 'deny')
    assert.equal(decide({ toolName: 'Task', toolInput: { subagent_type: 'Plan' }, env: inHerdr }), 'deny')
  })

  it('denies Codex spawn_agent inside Herdr only, with the same opt-out (#176)', () => {
    assert.equal(decide({ toolName: 'spawn_agent', toolInput: { message: 'x' }, env: inHerdr }), 'deny')
    assert.equal(decide({ toolName: 'spawn_agent', toolInput: {}, env: {} }), 'allow')
    assert.equal(decide({ toolName: 'spawn_agent', toolInput: {}, env: { ...inHerdr, FLEET_ALLOW_SUBAGENTS: '1' } }), 'allow')
  })

  it('allows the read-only helpers, background or not (#138, #302)', () => {
    for (const t of ['Explore', 'web-fetch', 'claude-code-guide']) {
      assert.equal(decide({ toolName: 'Agent', toolInput: { subagent_type: t }, env: inHerdr }), 'allow', t)
      assert.equal(
        decide({ toolName: 'Agent', toolInput: { subagent_type: t, run_in_background: true }, env: inHerdr }),
        'allow',
        `${t} in background`,
      )
    }
    assert.equal(decide({ toolName: 'Agent', toolInput: { subagent_type: 'explore' }, env: inHerdr }), 'deny')
    assert.equal(decide({ toolName: 'Agent', toolInput: { subagent_type: 'general-purpose' }, env: inHerdr }), 'deny')
  })

  it('allows outside Herdr, with the opt-out, for claude-security agents, and for other tools', () => {
    assert.equal(decide({ toolName: 'Agent', toolInput: {}, env: {} }), 'allow')
    assert.equal(decide({ toolName: 'Agent', toolInput: {}, env: { ...inHerdr, FLEET_ALLOW_SUBAGENTS: '1' } }), 'allow')
    assert.equal(
      decide({ toolName: 'Agent', toolInput: { subagent_type: 'claude-security:scan-verifier' }, env: inHerdr }),
      'allow',
    )
    assert.equal(decide({ toolName: 'Bash', toolInput: {}, env: inHerdr }), 'allow')
  })
})

describe('hook process', () => {
  const run = (payload, env) =>
    spawnSync(process.execPath, [HOOK], { input: JSON.stringify(payload), env: { PATH: process.env.PATH, ...env } })

  it('prints a PreToolUse deny inside Herdr', () => {
    const r = run({ tool_name: 'Agent', tool_input: { subagent_type: 'general-purpose' } }, inHerdr)
    assert.equal(r.status, 0)
    const out = JSON.parse(r.stdout.toString())
    assert.equal(out.hookSpecificOutput.hookEventName, 'PreToolUse')
    assert.equal(out.hookSpecificOutput.permissionDecision, 'deny')
    assert.match(out.hookSpecificOutput.permissionDecisionReason, /Herdr tab/)
    assert.doesNotMatch(out.hookSpecificOutput.permissionDecisionReason, /foreground|run_in_background/)
  })

  it('prints nothing outside Herdr and on bad input', () => {
    assert.equal(run({ tool_name: 'Agent', tool_input: {} }, {}).stdout.toString(), '')
    const bad = spawnSync(process.execPath, [HOOK], { input: 'not json', env: inHerdr })
    assert.equal(bad.status, 0)
    assert.equal(bad.stdout.toString(), '')
  })
})

describe('config alias (fleet.config.json guard.allowSubagentsEnv)', () => {
  const repo = mkdtempSync(join(tmpdir(), 'fleet-subagent-'))
  writeFileSync(join(repo, 'fleet.config.json'), JSON.stringify({ guard: { allowSubagentsEnv: ['MY_ALLOW_AGENTS'] } }))
  const home = mkdtempSync(join(tmpdir(), 'fleet-home-'))

  it('reads the list from the repo config, {} without one', () => {
    assert.deepEqual(guardList(loadFleetConfig({ start: repo, home }), 'allowSubagentsEnv'), ['MY_ALLOW_AGENTS'])
    assert.deepEqual(loadFleetConfig({ start: home, home }), {})
  })

  it('the hook lets the call through when the alias is set', () => {
    const payload = JSON.stringify({ tool_name: 'Agent', tool_input: { subagent_type: 'general-purpose' } })
    const env = { PATH: process.env.PATH, HOME: home, CLAUDE_PROJECT_DIR: repo, ...inHerdr }
    assert.equal(spawnSync(process.execPath, [HOOK], { input: payload, env: { ...env, MY_ALLOW_AGENTS: '1' } }).stdout.toString(), '')
    assert.match(spawnSync(process.execPath, [HOOK], { input: payload, env }).stdout.toString(), /"deny"/)
  })
})
