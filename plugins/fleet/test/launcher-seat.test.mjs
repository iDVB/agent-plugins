// The coordinator seat: one per Herdr workspace, remembered across restarts (replaces the 0.39 first-tab guess).
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import { main as launch } from '../bin/fleet-claude.mjs'
import { claimSeat, flagsRole, noteSeatName, readSeats, seatFile, seatStart } from '../scripts/seat.mjs'

/** A temp state dir and a git tree; env for pane `pane` inside Herdr. */
function world() {
  const root = mkdtempSync(join(tmpdir(), 'fleet-seat-'))
  const tree = join(root, 'tree')
  mkdirSync(join(tree, '.git'), { recursive: true })
  const state = join(root, 'state')
  const envFor = (pane, extra = {}) => ({ HERDR_ENV: '1', HERDR_PANE_ID: pane, XDG_STATE_HOME: state, ...extra })
  return { root, tree, state, envFor, file: seatFile({ XDG_STATE_HOME: state }) }
}

/** A fake Herdr: every pane is in workspace w1; `agents` are the live agents ({ pane_id }). */
const fakeHerdr =
  (agents = [], calls = []) =>
  (args) => {
    calls.push(args.join(' '))
    if (args[0] === 'pane') return { result: { pane: { pane_id: args[2], workspace_id: 'w1' } } }
    if (args[0] === 'agent') return { result: { agents: agents.map((p) => ({ pane_id: p, workspace_id: 'w1' })) } }
    return null
  }

const start = (w, pane, flags, agents = [], extra) =>
  seatStart({ env: w.envFor(pane, extra), cwd: w.tree, flags, herdr: fakeHerdr(agents), now: () => 0 })

describe('seatStart', () => {
  it('a plain start in a workspace with no seat takes it as coordinator and says so', () => {
    const w = world()
    const s = start(w, 'w1:p1', [])
    assert.equal(s.took, true)
    assert.deepEqual(s.flags, ['--role', 'coordinator'])
    assert.match(s.note, /coordinator seat is free; starting as coordinator \(claude -l base for the default\)/)
    assert.equal(readSeats(w.file).w1.pane, 'w1:p1')
    assert.equal(readSeats(w.file).w1.tree, w.tree)
  })

  it('a later plain tab, while the holder runs, gets the default and no line', () => {
    const w = world()
    start(w, 'w1:p1', [])
    const s = start(w, 'w1:p2', [], ['w1:p1', 'w1:p2'])
    assert.deepEqual(s, { flags: [], name: null, took: false, freed: false, ws: 'w1', note: null })
    assert.equal(readSeats(w.file).w1.pane, 'w1:p1')
  })

  it('a coordinator that restarts while its agents run comes back with its name and loadout, in any pane', () => {
    const w = world()
    start(w, 'w1:p1', ['--loadout', 'coordinator+browser'])
    assert.equal(noteSeatName({ env: w.envFor('w1:p1'), ws: 'w1', pane: 'w1:p1', name: 'lead' }), true)
    // same pane, its agents still running in p2 and p3
    let s = start(w, 'w1:p1', [], ['w1:p2', 'w1:p3'])
    assert.equal(s.took, true)
    assert.equal(s.name, 'lead')
    assert.deepEqual(s.flags, ['--loadout', 'coordinator+browser'])
    assert.match(s.note, /starting as lead, coordinator\+browser/)
    // the holder's pane is gone: a plain start in a new pane takes the seat; --add stacks on the seat's loadout
    s = start(w, 'w1:p9', ['--add', 'skills:x'], ['w1:p2'])
    assert.equal(s.took, true)
    assert.deepEqual(s.flags, ['--loadout', 'coordinator+browser', '--add', 'skills:x'])
    assert.equal(readSeats(w.file).w1.pane, 'w1:p9')
  })

  it('-l <other> never takes the seat, and in the holder\'s pane frees it', () => {
    const w = world()
    assert.equal(start(w, 'w1:p1', ['--loadout', 'base']).took, false)
    assert.equal(readSeats(w.file).w1, undefined)
    start(w, 'w1:p1', [])
    start(w, 'w1:p1', ['--loadout', 'base'], ['w1:p2'])
    assert.equal(readSeats(w.file).w1.pane, null)
    assert.equal(start(w, 'w1:p2', [], ['w1:p1']).took, true)
  })

  it('-l coordinator (or --role coordinator) takes a free seat; a held one starts as coordinator without it, with a line', () => {
    const w = world()
    assert.equal(start(w, 'w1:p1', ['--role', 'coordinator']).took, true)
    const s = start(w, 'w1:p2', ['--loadout', 'coordinator'], ['w1:p1'])
    assert.equal(s.took, false)
    assert.deepEqual(s.flags, ['--loadout', 'coordinator'])
    assert.match(s.note, /pane w1:p1\) holds this workspace's coordinator seat; starting as coordinator without it/)
    assert.equal(flagsRole(['--loadout', 'coordinator+comms']), 'coordinator')
    assert.equal(flagsRole(['--loadout', 'dev']), null)
  })

  it('a seat taken in another tree (a reused workspace id) is a new seat', () => {
    const w = world()
    start(w, 'w1:p1', ['--loadout', 'coordinator+browser'])
    noteSeatName({ env: w.envFor('w1:p1'), ws: 'w1', pane: 'w1:p1', name: 'lead' })
    const other = join(w.root, 'other')
    mkdirSync(join(other, '.git'), { recursive: true })
    const s = seatStart({ env: w.envFor('w1:p1'), cwd: other, flags: [], herdr: fakeHerdr() })
    assert.equal(s.name, null)
    assert.deepEqual(s.flags, ['--role', 'coordinator'])
  })

  it('outside Herdr or with FLEET_ROLE set: nothing, no Herdr call; Herdr not answering: one line', () => {
    const w = world()
    const calls = []
    assert.equal(seatStart({ env: {}, cwd: w.tree, flags: [], herdr: fakeHerdr([], calls) }).took, false)
    assert.equal(seatStart({ env: w.envFor('w1:p1', { FLEET_ROLE: 'worker' }), cwd: w.tree, flags: [], herdr: fakeHerdr([], calls) }).took, false)
    assert.deepEqual(calls, [])
    const s = seatStart({ env: w.envFor('w1:p1'), cwd: w.tree, flags: [], herdr: () => null })
    assert.equal(s.took, false)
    assert.match(s.note, /Herdr did not answer in 2s/)
  })

  it('claimSeat (herdr-wt\'s first agent in a new tree) takes the seat unless a live agent elsewhere holds it', () => {
    const w = world()
    const claim = (pane, agents, o = {}) => claimSeat({ env: w.envFor(pane), pane, cwd: w.tree, herdr: fakeHerdr(agents), now: () => 0, ...o })
    assert.equal(claim('w1:p1', [], { name: 'feat-x' }), 'claimed')
    assert.deepEqual(readSeats(w.file).w1, { tree: w.tree, pane: 'w1:p1', name: 'feat-x', flags: ['--role', 'coordinator'], at: new Date(0).toISOString() })
    assert.equal(claim('w1:p2', ['w1:p1']), 'held')
    assert.equal(claim('w1:p2', [], { herdr: () => null }), 'no-herdr')
    assert.equal(claimSeat({ cwd: w.tree }), 'outside')
    // its restart in the same pane comes back named
    assert.equal(start(w, 'w1:p1', []).name, 'feat-x')
  })

  it('noteSeatName writes only for the holder\'s pane, and only a change', () => {
    const w = world()
    start(w, 'w1:p1', [])
    const env = w.envFor('w1:p1')
    assert.equal(noteSeatName({ env, ws: 'w1', pane: 'w1:p2', name: 'x' }), false)
    assert.equal(noteSeatName({ env, ws: 'w1', pane: 'w1:p1', name: 'lead' }), true)
    assert.equal(noteSeatName({ env, ws: 'w1', pane: 'w1:p1', name: 'lead' }), false)
    assert.equal(noteSeatName({ env, ws: 'w9', pane: 'w1:p1', name: 'lead' }), false)
  })
})

function scene() {
  const w = world()
  const fleet = join(w.tree, 'plugins', 'fleet')
  for (const d of ['scripts', 'bin', '.claude-plugin']) mkdirSync(join(fleet, d), { recursive: true })
  writeFileSync(join(fleet, 'scripts', 'loadout.mjs'), '')
  writeFileSync(join(fleet, 'bin', 'fleet-claude.mjs'), '')
  writeFileSync(join(fleet, '.claude-plugin', 'plugin.json'), '{"name":"fleet","version":"9.0.0"}')
  writeFileSync(join(w.tree, 'fleet.config.json'), '{}')
  return { ...w, self: join(fleet, 'bin', 'fleet-claude.mjs') }
}

async function run(s, argv, { pane = 'w1:p2', agents = [], detached = [] } = {}) {
  const execs = []
  const errs = []
  await launch(argv, {
    cwd: s.tree,
    home: s.root,
    env: s.envFor(pane),
    self: s.self,
    herdr: fakeHerdr(agents),
    seat: await import('../scripts/seat.mjs'),
    paneName: await import('../scripts/pane-name.mjs'),
    err: (l) => errs.push(l),
    spawn: () => 0,
    detachName: (root, env) => detached.push(env.FLEET_AGENT_NAME),
    load: async () => ({ main: async (a, ctx) => (execs.push(a), ctx.spawn('claude', [], {})) }),
  })
  return { execs, errs }
}

describe('launcher and the seat', () => {
  it('a plain start that takes the seat passes --role coordinator to loadout exec and says so', async () => {
    const r = await run(scene(), ['-c'])
    assert.deepEqual(r.execs, [['exec', '--role', 'coordinator', '--', 'claude', '-c']])
    assert.match(r.errs.join('\n'), /coordinator seat is free/)
  })

  it('a launch flag for another loadout wins', async () => {
    const r = await run(scene(), ['-l', 'base'])
    assert.deepEqual(r.execs, [['exec', '--loadout', 'base', '--', 'claude']])
  })

  it('a later tab starts on the default, silently', async () => {
    const s = scene()
    await run(s, [], { pane: 'w1:p1' })
    const r = await run(s, [], { agents: ['w1:p1'] })
    assert.deepEqual(r.execs, [['exec', '--', 'claude']])
    assert.deepEqual(r.errs, [])
  })

  it('#368: a restart gets its name back as --name (seat name, else the pane\'s record), with a background restore', async () => {
    const s = scene()
    await run(s, [], { pane: 'w1:p1' })
    noteSeatName({ env: s.envFor('w1:p1'), ws: 'w1', pane: 'w1:p1', name: 'lead' })
    const detached = []
    let r = await run(s, ['-c'], { pane: 'w1:p5', detached })
    assert.deepEqual(r.execs, [['exec', '--role', 'coordinator', '--', 'claude', '-c', '--name', 'lead']])
    assert.deepEqual(detached, ['lead'])
    // a worker pane with a saved record, restarted with -l base -c
    mkdirSync(join(s.tree, '.fleet', 'names'), { recursive: true })
    writeFileSync(join(s.tree, '.fleet', 'names', 'w1_p7.json'), JSON.stringify({ name: 'smith', pane: 'w1:p7', cwd: s.tree }))
    r = await run(s, ['-l', 'base', '-c'], { pane: 'w1:p7', agents: ['w1:p5'] })
    assert.deepEqual(r.execs, [['exec', '--loadout', 'base', '--', 'claude', '-c', '--name', 'smith']])
    // a name given by hand wins
    r = await run(s, ['-l', 'base', '--name', 'x'], { pane: 'w1:p7', agents: ['w1:p5'] })
    assert.deepEqual(r.execs, [['exec', '--loadout', 'base', '--', 'claude', '--name', 'x']])
  })
})
