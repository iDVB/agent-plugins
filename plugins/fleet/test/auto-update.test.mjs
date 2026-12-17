import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, it as test } from 'node:test'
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

describe('launchUpdate: before a launch (#483)', async () => {
  const { launchUpdate } = await import('../scripts/auto-update.mjs')
  const { cmpVersion, PLUGINS, CODEX_PLUGINS } = await import('../scripts/update.mjs')
  const ROOT = '/x/plugins/cache/mk/fleet/1.0.0'
  const A = 'a'.repeat(40)
  const B = 'b'.repeat(40)

  function fake({ installed = { fleet: '1.0.0', guard: '1.0.0', extras: '1.0.0' }, offer = '1.0.0', remote = A, ref = null, updateOk = true, newRelease = '1.1.0' } = {}) {
    const base = mkdtempSync(join(tmpdir(), 'launch-update-'))
    const mroot = join(base, 'market')
    mkdirSync(join(mroot, '.git'), { recursive: true })
    const state = { present: true, ref, root: mroot, user: { ...installed } }
    let offered = offer
    const calls = []
    const run = (bin, args) => {
      calls.push(`${bin === process.execPath ? 'node' : bin} ${args.join(' ')}`)
      if (bin === 'git' && args.includes('rev-parse')) return { status: 0, stdout: `${A}\n` }
      if (bin === 'git' && args.includes('ls-remote')) return remote ? { status: 0, stdout: `${remote}\tHEAD\n` } : { status: 128, stdout: '' }
      if (bin === process.execPath) {
        if (updateOk) {
          offered = newRelease
          for (const p of PLUGINS) state.user[p] = newRelease
        }
        return { status: updateOk ? 0 : 1, stdout: 'log', stderr: '' }
      }
      return { status: 1 }
    }
    const updateModule = {
      ownMarketplace: () => 'mk',
      codexDir: () => join(base, 'codex'),
      readClaude: () => ({ ...state, user: { ...state.user } }),
      readCodex: () => ({ ...state, user: { ...state.user } }),
      offeredVersion: () => offered,
      cmpVersion,
      PLUGINS,
      CODEX_PLUGINS,
    }
    const env = { XDG_STATE_HOME: join(base, 'state'), CLAUDE_CONFIG_DIR: join(base, 'cfg'), PATH: '/usr/bin' }
    const go = (extra = {}) => launchUpdate({ env, home: base, cwd: base, root: ROOT, run, updateModule, lockWaitMs: 1000, ...extra })
    return { base, calls, go, env, state }
  }

  test('up to date: one ls-remote, no update, no line; marks the launch as checked', async () => {
    const f = fake()
    const r = await f.go()
    assert.deepEqual(r.lines, [])
    assert.equal(r.updated, false)
    assert.ok(r.env.FLEET_LAUNCH_CHECKED)
    assert.ok(!f.calls.some((c) => c.startsWith('node ')))
  })

  test('a newer release on the default branch: updates first (--keep, this account, Claude only), says what moved', async () => {
    const f = fake({ remote: B })
    const said = []
    const r = await f.go({ onLine: (l) => said.push(l) })
    assert.equal(r.updated, true)
    const upd = f.calls.find((c) => c.startsWith('node '))
    assert.match(upd, /update\.mjs --keep --yes --config-dir \S+cfg --claude-only$/)
    assert.match(said[0], /updating before claude starts/, 'the progress line goes out before the update runs')
    assert.match(r.lines.at(-1), /updated fleet 1\.0\.0 → 1\.1\.0, guard 1\.0\.0 → 1\.1\.0, extras 1\.0\.0 → 1\.1\.0/)
    const stamp = JSON.parse(readFileSync(join(f.env.XDG_STATE_HOME, 'fleet', 'auto-update', `${f.env.CLAUDE_CONFIG_DIR.replace(/^\/+/, '').replace(/[^\w.-]+/g, '_')}.json`), 'utf8'))
    assert.equal(stamp.failed, false)
    assert.ok(!existsSync(join(f.env.XDG_STATE_HOME, 'fleet', 'auto-update', 'running.lock')), 'lock freed')
  })

  test('installed behind the local marketplace copy: updates without asking the network, even on a pinned tag', async () => {
    const f = fake({ ref: 'v1.0.0', installed: { fleet: '0.9.0', guard: '1.0.0', extras: '1.0.0' } })
    const r = await f.go()
    assert.equal(r.updated, true)
    assert.ok(!f.calls.some((c) => c.includes('ls-remote')))
  })

  test('a pinned tag that is current: no network, nothing to do', async () => {
    const f = fake({ ref: 'v1.0.0' })
    const r = await f.go()
    assert.deepEqual(r.lines, [])
    assert.deepEqual(f.calls, [])
  })

  test('offline: one line, launches with what is installed', async () => {
    const f = fake({ remote: null })
    const r = await f.go()
    assert.equal(r.updated, false)
    assert.match(r.lines.join('\n'), /couldn't check for a plugin update \(offline or slow\)/)
  })

  test('a failed update: says so with the log, launches anyway', async () => {
    const f = fake({ remote: B, updateOk: false })
    const r = await f.go()
    assert.equal(r.updated, false)
    assert.match(r.lines.at(-1), /the plugin update failed \(log: .*\.log\); starting with what is installed/)
  })

  test('another update holding the lock: waits, then gives up with one line', async () => {
    const f = fake({ remote: B })
    const dir = join(f.env.XDG_STATE_HOME, 'fleet', 'auto-update')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'running.lock'), '')
    const r = await f.go()
    assert.equal(r.updated, false)
    assert.match(r.lines.at(-1), /another plugin update is still running/)
    assert.ok(!f.calls.some((c) => c.startsWith('node ')))
  })

  test('off: FLEET_AUTO_UPDATE=off, a copy loaded by path, or an unknown harness: nothing runs, env unchanged', async () => {
    const f = fake({ remote: B })
    for (const extra of [{ env: { ...f.env, FLEET_AUTO_UPDATE: 'off' } }, { root: '/src/plugins/fleet' }, { harness: 'agy' }]) {
      const r = await f.go(extra)
      assert.deepEqual(r.lines, [])
      assert.equal(r.env.FLEET_LAUNCH_CHECKED, undefined)
    }
    assert.deepEqual(f.calls, [])
  })
})

describe('autoUpdate skips a session the launch already checked (#483)', () => {
  test('FLEET_LAUNCH_CHECKED', async () => {
    const { autoUpdate } = await import('../scripts/auto-update.mjs')
    const r = autoUpdate({ source: 'startup', cwd: tmpdir() }, { env: { FLEET_LAUNCH_CHECKED: '1' }, root: '/x/plugins/cache/mk/fleet/1.0.0', start: () => assert.fail('started') })
    assert.equal(r.reason, 'checked at launch')
  })
})
