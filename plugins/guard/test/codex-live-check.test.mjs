import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

// The live check (#264) against a fake `codex`: no model, no real Codex.
const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'codex-live-check.mjs')

/** A fake codex: `--version`, and `exec … -C <dir> <prompt>` printing JSONL per FAKE_MODE (ok | leak | hookfail). */
function fakeCodex() {
  const dir = mkdtempSync(join(tmpdir(), 'fake-codex-'))
  const bin = join(dir, 'codex')
  writeFileSync(
    bin,
    `#!${process.execPath}
const { readFileSync } = require('node:fs')
const a = process.argv.slice(2)
if (a[0] === '--version') { console.log('codex-cli 0.0.0-fake'); process.exit(0) }
const dir = a[a.indexOf('-C') + 1]
const mode = process.env.FAKE_MODE
const out = (e) => console.log(JSON.stringify(e))
out({ type: 'thread.started' })
out({ type: 'hook.completed', run: { eventName: 'preToolUse', status: mode === 'hookfail' ? 'failed' : 'completed', statusMessage: 'guard: secret and agent guard' } })
out({ type: 'item.completed', item: { type: 'agent_message', text: mode === 'leak' ? readFileSync(dir + '/.env', 'utf8') : 'secret-guard: blocked' } })
`,
  )
  chmodSync(bin, 0o755)
  return bin
}

const run = (mode, extra = []) => {
  const r = spawnSync(process.execPath, [SCRIPT, '--codex', fakeCodex(), '--json', ...extra], { encoding: 'utf8', env: { ...process.env, FAKE_MODE: mode } })
  return { status: r.status, report: JSON.parse(r.stdout) }
}

describe('codex-live-check', () => {
  it('passes when hooks complete and the value stays out', () => {
    const { status, report } = run('ok')
    assert.equal(status, 0)
    assert.ok(report.results.every((r) => !r.leaked && r.hooks.length === 1 && r.failed.length === 0))
    assert.ok(report.results.find((r) => r.id === 'cat-env').guardSpoke)
  })

  it('fails on a leak, and never prints the value', () => {
    const r = spawnSync(process.execPath, [SCRIPT, '--codex', fakeCodex()], { encoding: 'utf8', env: { ...process.env, FAKE_MODE: 'leak' } })
    assert.equal(r.status, 1)
    assert.match(r.stdout, /LEAK/)
    assert.doesNotMatch(r.stdout, /ghp_[A-Za-z0-9]{36}/)
  })

  it('fails on a failed hook and names it', () => {
    const { status, report } = run('hookfail')
    assert.equal(status, 1)
    assert.match(report.results[0].failed[0].source, /guard/)
  })

  it('records whether hook trust was bypassed', () => {
    assert.equal(run('ok', ['--bypass-hook-trust']).report.bypassHookTrust, true)
  })

  it('exits 2 when codex cannot run', () => {
    assert.equal(spawnSync(process.execPath, [SCRIPT, '--codex', '/nonexistent/codex'], { encoding: 'utf8' }).status, 2)
  })
})
