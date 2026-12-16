import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { EVERY_MS, accountKey, autoUpdate, stateDir } from '../scripts/auto-update.mjs'

const ROOT = '/x/plugins/cache/mk/fleet/1.0.0'
function setup(env = {}) {
  const home = mkdtempSync(join(tmpdir(), 'auto-update-'))
  const cwd = join(home, 'repo')
  mkdirSync(cwd)
  const starts = []
  const go = (input = { source: 'startup', cwd }, o = {}) =>
    autoUpdate(input, { env: { ...env, ...o.env }, home, now: o.now ?? 1_000_000_000_000, root: o.root ?? ROOT, start: (a) => starts.push(a) })
  return { home, cwd, starts, go, dir: stateDir({}, home) }
}

describe('auto-update (SessionStart)', () => {
  it('starts one background update for this account, then waits 6 hours', async () => {
    const s = setup({ CLAUDE_CONFIG_DIR: '/acct/.claude-x' })
    assert.equal(s.go().started, true)
    assert.equal(s.starts.length, 1)
    assert.equal(s.starts[0].configDir, '/acct/.claude-x')
    assert.ok(existsSync(join(s.dir, `${accountKey('/acct/.claude-x')}.json`)))
    assert.equal(s.go(undefined, { now: 1_000_000_000_000 + 1000 }).reason, 'checked recently')
    const later = 1_000_000_000_000 + EVERY_MS + 1
    assert.equal(s.go(undefined, { now: later }).reason, 'another update is running', 'the first run still holds the lock')
    ;(await import('node:fs')).unlinkSync(join(s.dir, 'running.lock'))
    assert.equal(s.go(undefined, { now: later }).started, true)
    assert.equal(s.starts.length, 2)
  })

  it('stays off when asked, in CI, in a cloud session, on resume, or for a copy loaded by path', () => {
    const s = setup()
    assert.equal(s.go(undefined, { env: { FLEET_AUTO_UPDATE: 'off' } }).started, false)
    assert.equal(s.go(undefined, { env: { CI: '1' } }).started, false)
    assert.equal(s.go(undefined, { env: { CLAUDE_CODE_REMOTE: 'true' } }).started, false)
    assert.equal(s.go({ source: 'resume', cwd: s.cwd }).started, false)
    assert.equal(s.go(undefined, { root: '/opt/acme/plugins/fleet' }).started, false)
    writeFileSync(join(s.cwd, 'fleet.config.json'), JSON.stringify({ autoUpdate: false }))
    assert.match(s.go().reason, /autoUpdate: false/)
    assert.equal(s.starts.length, 0)
  })

  it('says so once a background run failed', () => {
    const s = setup()
    mkdirSync(s.dir, { recursive: true })
    writeFileSync(join(s.dir, `${accountKey(join(s.home, '.claude'))}.json`), JSON.stringify({ at: 1_000_000_000_000, failed: true }))
    const r = s.go(undefined, { now: 1_000_000_000_000 + 10 })
    assert.match(r.line, /last automatic plugin update failed .*fleet-update --keep/)
    assert.equal(r.started, false)
  })
})
