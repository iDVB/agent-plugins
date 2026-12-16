import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import { choiceFile, launchAccount, readChoice, writeChoice, accountsConfig } from '../scripts/account.mjs'
import { plan, runBatch } from '../scripts/loadout-add.mjs'
import { COMMANDS, crossAccountResume, main } from '../scripts/loadout.mjs'
import { whoLines } from '../scripts/registry.mjs'

const INV = { version: '9.9.9', at: '2026-01-01T00:00:00Z', tools: ['Bash'], skills: [], plugins: [], installed: [], mcp: [] }

const put = (file, v) => {
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, typeof v === 'string' ? v : JSON.stringify(v, null, 2))
}

/**
 * A scratch machine: HOME with accounts.json (acme on ~/.claude, acme-2 on ~/.claude-2, work in group work), a repo
 * `smith-mono` with a fleet.config.json, and a state dir. Nothing reads the real home.
 */
function machine({ choice } = {}) {
  // real path: macOS's temp folder is behind a symlink, and config dirs are compared resolved
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'fleet-acct-')))
  const home = join(root, 'home')
  for (const d of ['.claude', '.claude-2', '.claude-work']) mkdirSync(join(home, d), { recursive: true })
  put(join(home, '.config', 'fleet', 'accounts.json'), {
    version: 1,
    accounts: [
      { id: 'acme', label: 'A', configDir: '~/.claude' },
      { id: 'acme-2', label: 'A2', configDir: '~/.claude-2' },
      { id: 'work', label: 'W', configDir: '~/.claude-work', group: 'work' },
    ],
    default: 'acme',
  })
  if (choice) put(join(home, '.config', 'fleet', 'account-choice.json'), choice)
  const cwd = join(root, 'smith-mono')
  mkdirSync(join(cwd, '.git'), { recursive: true })
  writeFileSync(join(cwd, '.git', 'HEAD'), 'ref: refs/heads/main\n')
  put(join(cwd, 'fleet.config.json'), { loadouts: {} })
  const env = (extra = {}) => ({ HOME: home, XDG_STATE_HOME: join(root, 'state'), ...extra })
  const dir = (d) => join(home, d)
  return { root, home, cwd, env, dir }
}

describe('account choice per group (#450)', () => {
  it('no choice: launches keep the account their shell has', () => {
    const m = machine()
    assert.equal(launchAccount({ env: m.env({ CLAUDE_CONFIG_DIR: m.dir('.claude-2') }) }), null)
  })

  it("a launch reads the choice at launch time, not the shell's inherited CLAUDE_CONFIG_DIR", () => {
    const m = machine({ choice: { choice: { default: 'acme' } } })
    const la = launchAccount({ env: m.env({ CLAUDE_CONFIG_DIR: m.dir('.claude-2'), KEEP: 'x' }) })
    assert.equal(la.from.id, 'acme-2')
    assert.equal(la.to.id, 'acme')
    assert.equal(la.changed, true)
    assert.equal('CLAUDE_CONFIG_DIR' in la.env, false, 'the default ~/.claude is no CLAUDE_CONFIG_DIR at all')
    assert.equal(la.env.KEEP, 'x')
    const back = machine({ choice: { choice: { default: 'acme-2' } } })
    const b = launchAccount({ env: back.env() })
    assert.equal(b.from.id, 'acme')
    assert.equal(b.env.CLAUDE_CONFIG_DIR, back.dir('.claude-2'))
  })

  it("moves only within a group, and leaves a config dir accounts.json doesn't know alone", () => {
    const m = machine({ choice: { choice: { default: 'acme-2' } } })
    assert.equal(launchAccount({ env: m.env({ CLAUDE_CONFIG_DIR: m.dir('.claude-work') }) }), null)
    assert.equal(launchAccount({ env: m.env({ CLAUDE_CONFIG_DIR: join(m.root, 'elsewhere') }) }), null)
  })

  it('a link shares the choice with an outside switcher: its plain-text file, names mapped', () => {
    const m = machine()
    const outside = join(m.home, '.config', 'other', 'bucket')
    put(join(m.home, '.config', 'fleet', 'account-choice.json'), { links: { default: { file: '~/.config/other/bucket', names: { acme: 'main', 'acme-2': 'second' } } } })
    put(outside, 'second\n')
    const cfg = accountsConfig(m.env())
    assert.equal(readChoice(cfg, 'default', { env: m.env() }).id, 'acme-2')
    assert.equal(launchAccount({ env: m.env() }).to.id, 'acme-2')
    assert.equal(writeChoice(cfg, cfg.accounts[0], { env: m.env() }), outside)
    assert.equal(readFileSync(outside, 'utf8'), 'main\n')
    assert.equal(readChoice(cfg, 'default', { env: m.env() }).id, 'acme')
  })

  it('writeChoice keeps the other groups', () => {
    const m = machine({ choice: { choice: { work: 'work' } } })
    const cfg = accountsConfig(m.env())
    writeChoice(cfg, cfg.accounts[1], { env: m.env() })
    assert.deepEqual(JSON.parse(readFileSync(choiceFile(m.env()), 'utf8')).choice, { work: 'work', default: 'acme-2' })
  })
})

describe('loadout exec on the chosen account (#450)', () => {
  const exec = async (m, argv, env, extra = {}) => {
    const calls = []
    const err = []
    const code = await main(argv, { cwd: m.cwd, home: m.home, env, inventory: () => INV, out: () => {}, err: (s) => err.push(s), spawn: (...a) => (calls.push(a), 0), ...extra })
    return { code, calls, err }
  }

  it('starts claude on the chosen account, says so, and probes the inventory there', async () => {
    const m = machine({ choice: { choice: { default: 'acme-2' } } })
    let probed = null
    const r = await exec(m, ['exec', 'base', '--', 'claude'], m.env(), { inventory: (o) => ((probed = o), INV) })
    assert.equal(r.code, 0)
    assert.equal(r.calls[0][2].CLAUDE_CONFIG_DIR, m.dir('.claude-2'))
    assert.equal(probed.configDir, m.dir('.claude-2'))
    assert.ok(r.err.some((l) => /^loadout: starting on account acme-2 \(~\/\.claude-2\), the account choice .*; this shell had acme$/.test(l)), r.err.join('\n'))
    const keep = await exec(m, ['exec', 'base', '--', 'claude'], m.env({ FLEET_ACCOUNT: 'keep' }))
    assert.equal(keep.calls[0][2].CLAUDE_CONFIG_DIR, undefined)
  })

  it('a resume of a session from another account continues in a copy (--fork-session)', async () => {
    const m = machine({ choice: { choice: { default: 'acme' } } })
    const rec = { session: 'abc', configDir: m.dir('.claude-2') }
    const statePut = join(m.root, 'state', 'fleet', 'agents', 'abc.json')
    put(statePut, rec)
    const cfg = accountsConfig(m.env())
    const err = []
    const to = cfg.accounts[0]
    const look = (id) => (id === 'abc' ? m.dir('.claude-2') : id === 'same' ? m.dir('.claude') : null)
    assert.deepEqual(crossAccountResume(['--resume', 'abc', 'hi'], to, { env: m.env(), err: (s) => err.push(s), configDirOf: look }), ['--resume', 'abc', '--fork-session', 'hi'])
    assert.match(err[0], /session abc ran on account acme-2; it continues on acme in a copy with a new session id/)
    assert.deepEqual(crossAccountResume(['--resume', 'same', 'hi'], to, { env: m.env(), configDirOf: look }), ['--resume', 'same', 'hi'])
    assert.deepEqual(crossAccountResume(['--resume', 'nobody'], to, { env: m.env(), configDirOf: look }), ['--resume', 'nobody'])
    assert.deepEqual(crossAccountResume(['--resume=abc'], to, { env: m.env(), configDirOf: look }), ['--resume=abc', '--fork-session'])
    assert.deepEqual(crossAccountResume(['-c'], to, { env: m.env(), configDirOf: look }), ['-c'])
  })

  it('#449: a coordinator launch never carries a task name, not even one its shell inherited', async () => {
    const m = machine()
    const r = await exec(m, ['exec', 'coordinator', '--', 'claude', '--name', 'side-task'], m.env({ FLEET_AGENT_NAME: 'side-task' }))
    assert.equal(r.code, 0, r.err.join('\n'))
    assert.equal(r.calls[0][2].FLEET_AGENT_NAME, undefined)
    const w = await exec(m, ['exec', 'base', '--', 'claude', '--name', 'api-fix'], m.env())
    assert.equal(w.calls[0][2].FLEET_AGENT_NAME, 'api-fix')
  })
})

describe('loadout account (#450)', () => {
  const S = (n) => `0000000${n}-0000-4000-8000-00000000000${n}`
  /** Live agents as registry.liveAgents gives them. */
  const live = (m) => [
    { session: S(1), harness: 'claude', pane: 'w1:p1', repo: 'smith-mono', branch: 'main', role: 'coordinator', task: null, loadout: 'coordinator', configDir: m.dir('.claude-2'), rec: {} },
    { session: S(2), harness: 'claude', pane: 'w1:p2', repo: 'smith-mono', branch: 'feat-x', role: 'worker', task: 'api-fix', loadout: 'base+browser', configDir: m.dir('.claude-2'), rec: { coordinator: 'coordinator@main' } },
    { session: S(3), harness: 'claude', pane: 'w1:p3', repo: 'smith-mono', branch: 'main', role: 'agent', task: 'docs', loadout: 'base', configDir: m.dir('.claude'), rec: {} },
    { session: S(4), harness: 'claude', pane: 'w2:p1', repo: 'other-repo', branch: 'main', role: 'coordinator', loadout: 'coordinator', configDir: m.dir('.claude-2'), rec: {} },
    { session: S(5), harness: 'claude', pane: 'w1:p5', repo: 'smith-mono', branch: 'main', role: 'agent', task: 'work-thing', loadout: 'base', configDir: m.dir('.claude-work'), rec: {} },
    { session: S(6), harness: 'claude', pane: 'w1:p6', repo: 'smith-mono', branch: 'main', role: 'agent', task: 'old', loadout: 'base', configDir: null, rec: null },
    { session: 't-1', harness: 'codex', pane: 'w1:p7', repo: 'smith-mono', branch: 'main', role: 'agent', task: 'cx', loadout: 'base', configDir: null, rec: {} },
  ]
  const run = async (m, argv, env) => {
    const out = []
    const plans = []
    const batches = []
    const code = await main(argv, { cwd: m.cwd, home: m.home, env, bin: '/f/bin/loadout', liveAgents: () => live(m), out: (s) => out.push(s), err: (s) => out.push(s), writePlan: (p) => (plans.push(p), '/tmp/plan.json'), detachBatch: (f) => batches.push(f) })
    return { code, out: out.join('\n'), plans, batches }
  }

  it('lists each group, its choice and the live sessions on each account', async () => {
    const m = machine({ choice: { choice: { default: 'acme' } } })
    const r = await run(m, ['account'], m.env())
    assert.equal(r.code, 0)
    assert.match(r.out, /^group default: choice acme · .*account-choice\.json$/m)
    assert.match(r.out, /^ {2}acme \[A\] {2}\(~\/\.claude\) {2}<- chosen {2}· {2}live: docs@main$/m)
    assert.match(r.out, /^ {2}acme-2 \[A2\] {2}\(~\/\.claude-2\) {2}· {2}live: coordinator@main, api-fix@feat-x, coordinator@main$/m)
    assert.match(r.out, /^group work: choice none/m)
    assert.match(r.out, /account not known .*: old@main/)
    assert.equal(r.plans.length, 0)
  })

  it("with an id: sets the choice, restarts this repo's sessions on another account of that group, the caller last", async () => {
    const m = machine()
    const r = await run(m, ['account', 'acme'], m.env({ HERDR_PANE_ID: 'w1:p1' }))
    assert.equal(r.code, 0, r.out)
    assert.equal(JSON.parse(readFileSync(choiceFile(m.env()), 'utf8')).choice.default, 'acme')
    assert.equal(r.batches.length, 1)
    const b = r.plans[0]
    assert.equal(b.selfLast, true)
    assert.deepEqual(b.batch.map((x) => x.pane), ['w1:p2', 'w1:p1'], 'the worker, then the caller; not the other repo, the work account, the one already there, an unknown one or codex')
    assert.match(b.batch[0].command, /^\/f\/bin\/loadout exec base\+browser --role worker --coordinator coordinator@main -- claude --resume 00000002-\S+ --name api-fix 'Restarted on the Claude account acme \(loadout account\)/)
    assert.match(b.batch[1].command, /exec coordinator --role coordinator -- claude --resume 00000001-\S+ 'Restarted on the Claude account acme/)
    assert.doesNotMatch(b.batch[1].command, /--name/)
    assert.match(r.out, /restarting on acme, each when it is idle.*: api-fix@feat-x; this session \(coordinator@main\) last/)
    assert.match(r.out, /left alone, account not known .*: old@main/)
  })

  it('--no-restart only sets the choice; an unknown id is refused', async () => {
    const m = machine()
    const r = await run(m, ['account', 'acme-2', '--no-restart'], m.env())
    assert.equal(r.code, 0)
    assert.equal(r.plans.length, 0)
    assert.match(r.out, /--no-restart: live sessions stay/)
    const bad = await run(m, ['account', 'nope'], m.env())
    assert.equal(bad.code, 1)
    assert.match(bad.out, /unknown account "nope"/)
  })

  it('the batch helper restarts the others side by side, then the caller', async () => {
    const order = []
    const one = async (p) => (order.push(`start ${p.pane}`), await null, order.push(`done ${p.pane}`), 0)
    const self = async (p) => (order.push(`self ${p.pane}`), 'restarted')
    await runBatch({ batch: [{ pane: 'a', command: 'x' }, { pane: 'b', command: 'y' }, { pane: 'me', command: 'z' }], selfLast: true }, { one, self })
    assert.deepEqual(order.slice(0, 2), ['start a', 'start b'], 'both started before either finished')
    assert.equal(order.at(-1), 'self me')
  })

  it('the restart prompt says the account it moved to', () => {
    const p = plan({ current: 'base', id: 'x', harness: 'claude', account: 'acme', bin: '/f/bin/loadout' })
    assert.match(p.command, /'Restarted on the Claude account acme \(loadout account\), same loadout base\./)
  })

  it('fleet-msg who shows each Claude session\'s account', () => {
    const lines = whoLines(
      [
        { role: 'coordinator', branch: 'main', harness: 'claude', loadout: 'coordinator', configDir: '/h/.claude-2', pane: 'w1:p1', session: 's1', places: new Set(['main']), rec: {} },
        { role: 'agent', task: 'cx', branch: 'main', harness: 'codex', loadout: 'base', pane: 'w1:p2', session: 's2', places: new Set(['main']), rec: {} },
      ],
      { account: (d) => (d === '/h/.claude-2' ? 'acme-2' : null) },
    )
    assert.match(lines[0], /claude coordinator {2}· {2}account acme-2 {2}· {2}pane w1:p1/)
    assert.doesNotMatch(lines[1], /account/)
  })
})

describe('--help is help only (#449)', () => {
  it('every command prints its usage and does nothing else', async () => {
    const fail = (what) => () => assert.fail(`${what} ran on --help`)
    for (const cmd of Object.keys(COMMANDS)) {
      for (const flag of ['--help', '-h']) {
        const out = []
        const code = await main([cmd, flag], { out: (s) => out.push(s), err: (s) => out.push(s), detach: fail('detach'), detachBatch: fail('detachBatch'), writePlan: fail('writePlan'), spawn: fail('spawn'), herdr: fail('herdr'), inventory: fail('inventory') })
        assert.equal(code, 0, `${cmd} ${flag}`)
        assert.match(out.join('\n'), /^usage/, `${cmd} ${flag}`)
      }
    }
  })

  it('loadout restart --help names the restart; loadout help <cmd> does too', async () => {
    const out = []
    await main(['restart', '--help'], { out: (s) => out.push(s), err: (s) => out.push(s), env: { HERDR_PANE_ID: 'w1:p1', CLAUDE_CODE_SESSION_ID: 'abc' } })
    assert.match(out[0], /^usage:\n {2}loadout restart {2,}the same restart/)
    const h = []
    await main(['help', 'account'], { out: (s) => h.push(s) })
    assert.match(h[0], /loadout account \[<id>\] \[--no-restart\]/)
  })
})
