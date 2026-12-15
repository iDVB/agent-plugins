// #396: inside Herdr, only the first agent in a workspace starts as coordinator; a flag or a later tab gets the default.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import { firstTabRole, main as launch } from '../bin/fleet-claude.mjs'

const HERDR = { HERDR_ENV: '1', HERDR_PANE_ID: 'w1:p2' }

/** A fake Herdr: this pane in workspace w1, plus `others` agents ({ workspace_id, pane_id }). */
const fakeHerdr =
  (others = [], calls = []) =>
  (args) => {
    calls.push(args.join(' '))
    if (args[0] === 'pane') return { result: { pane: { pane_id: args[2], workspace_id: 'w1' } } }
    if (args[0] === 'agent') return { result: { agents: others } }
    return null
  }

describe('firstTabRole (#396)', () => {
  it('the only agent in its workspace is the coordinator', () => {
    assert.equal(firstTabRole(HERDR, fakeHerdr()), 'coordinator')
    // Its own pane listed (a relaunch in the same pane) and agents in other workspaces don't count.
    assert.equal(
      firstTabRole(
        HERDR,
        fakeHerdr([
          { workspace_id: 'w1', pane_id: 'w1:p2' },
          { workspace_id: 'w9', pane_id: 'w9:p1' },
        ]),
      ),
      'coordinator',
    )
  })

  it('a second tab in the workspace gets the default', () => {
    assert.equal(firstTabRole(HERDR, fakeHerdr([{ workspace_id: 'w1', pane_id: 'w1:p1' }])), null)
  })

  it('outside Herdr, with a role already set, or when Herdr does not answer: no role, and no Herdr call when not needed', () => {
    const calls = []
    assert.equal(firstTabRole({}, fakeHerdr([], calls)), null)
    assert.equal(firstTabRole({ ...HERDR, FLEET_ROLE: 'worker' }, fakeHerdr([], calls)), null)
    assert.deepEqual(calls, [])
    assert.equal(
      firstTabRole(HERDR, () => null),
      null,
    )
  })
})

function scene() {
  const home = mkdtempSync(join(tmpdir(), 'fleet-first-tab-'))
  const repo = join(home, 'repo')
  const fleet = join(repo, 'plugins', 'fleet')
  for (const d of ['scripts', 'bin', '.claude-plugin'])
    mkdirSync(join(fleet, d), { recursive: true })
  writeFileSync(join(fleet, 'scripts', 'loadout.mjs'), '')
  writeFileSync(join(fleet, 'bin', 'fleet-claude.mjs'), '')
  writeFileSync(join(fleet, '.claude-plugin', 'plugin.json'), '{"name":"fleet","version":"9.0.0"}')
  return { home, repo, self: join(fleet, 'bin', 'fleet-claude.mjs') }
}

async function run(argv, { env = HERDR, others = [] } = {}) {
  const s = scene()
  const execs = []
  const errs = []
  await launch(argv, {
    cwd: s.repo,
    home: s.home,
    env,
    self: s.self,
    herdr: fakeHerdr(others),
    err: (l) => errs.push(l),
    spawn: () => 0,
    load: async () => ({ main: async (a, ctx) => (execs.push(a), ctx.spawn('claude', [], {})) }),
  })
  return { execs, errs }
}

describe('launcher first-tab rule (#396)', () => {
  it('a plain start as the first agent passes --role coordinator to loadout exec and says so', async () => {
    const r = await run(['-c'])
    assert.deepEqual(r.execs, [['exec', '--role', 'coordinator', '--', 'claude', '-c']])
    assert.match(r.errs.join('\n'), /first agent in this Herdr workspace, starting as coordinator/)
  })

  it('a launch flag wins', async () => {
    const r = await run(['-l', 'base'])
    assert.deepEqual(r.execs, [['exec', '--loadout', 'base', '--', 'claude']])
  })

  it('a later tab starts on the default', async () => {
    const r = await run([], { others: [{ workspace_id: 'w1', pane_id: 'w1:p1' }] })
    assert.deepEqual(r.execs, [['exec', '--', 'claude']])
    assert.deepEqual(r.errs, [])
  })
})
