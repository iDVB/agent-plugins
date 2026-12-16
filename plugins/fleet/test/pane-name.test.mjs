import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import { defaultName, main, readName, recordPath, syncOnce, waitAndSync } from '../scripts/pane-name.mjs'
import { readSeats, seatFile, writeSeat } from '../scripts/seat.mjs'

/** A git-tree folder (treeRoot looks for .git). */
function tree() {
  const d = mkdtempSync(join(tmpdir(), 'pane-name-'))
  mkdirSync(join(d, '.git'))
  return d
}

/** Fake herdr: `agent list` returns `list()`, `agent rename` is recorded and names the pane. */
function fakeHerdr(agents) {
  const calls = []
  const run = (cmd, args) => {
    calls.push([cmd, ...args])
    if (args[0] === 'agent' && args[1] === 'list') return JSON.stringify({ result: { agents: typeof agents === 'function' ? agents() : agents } })
    if (args[0] === 'agent' && args[1] === 'rename') {
      const list = typeof agents === 'function' ? agents() : agents
      const a = list.find((x) => x.pane_id === args[2])
      if (a) a.name = args[3]
      return '{}'
    }
    throw new Error(`unexpected ${cmd} ${args.join(' ')}`)
  }
  return { run, calls }
}

// a temp state dir: the seat (seat.mjs) is never the real one
const STATE = mkdtempSync(join(tmpdir(), 'pane-name-state-'))
const env = (o = {}) => ({ HERDR_PANE_ID: 'w1:p2', XDG_STATE_HOME: STATE, ...o })
const now = () => Date.parse('2026-12-14T12:00:00Z')

describe('pane-name', () => {
  it('does nothing outside Herdr', async () => {
    const { run, calls } = fakeHerdr([])
    assert.equal(syncOnce({ env: {}, run }), 'outside')
    assert.equal(await main('session', { env: {}, run }), 'outside')
    assert.equal(calls.length, 0)
  })

  it('remembers a named pane, once', () => {
    const cwd = tree()
    const { run } = fakeHerdr([{ pane_id: 'w1:p2', agent: 'claude', name: 'smith', cwd }])
    assert.equal(syncOnce({ env: env(), run, now }), 'saved')
    const rec = JSON.parse(readFileSync(recordPath(cwd, 'w1:p2'), 'utf8'))
    assert.deepEqual({ ...rec, at: undefined }, { name: 'smith', pane: 'w1:p2', cwd, at: undefined })
    assert.equal(syncOnce({ env: env(), run, now }), 'kept')
    assert.match(recordPath(cwd, 'w1:p2'), /\.fleet\/names\/w1_p2\.json$/)
  })

  it('restores the saved name on a restarted, unnamed session', () => {
    const cwd = tree()
    const agents = [{ pane_id: 'w1:p2', agent: 'claude', name: 'smith', cwd }]
    const { run, calls } = fakeHerdr(agents)
    syncOnce({ env: env(), run, now })
    delete agents[0].name // /exit, then claude -c: Herdr clears the name
    assert.equal(syncOnce({ env: env(), run, now }), 'restored:smith')
    assert.deepEqual(calls.at(-1), ['herdr', 'agent', 'rename', 'w1:p2', 'smith'])
  })

  it('never takes a name another live pane holds', () => {
    const cwd = tree()
    const agents = [{ pane_id: 'w1:p2', agent: 'claude', name: 'smith', cwd }]
    const { run, calls } = fakeHerdr(agents)
    syncOnce({ env: env(), run, now })
    delete agents[0].name
    agents.push({ pane_id: 'w1:p9', agent: 'codex', name: 'smith', cwd })
    assert.equal(syncOnce({ env: env(), run, now }), 'taken:smith')
    assert.ok(!calls.some((c) => c[2] === 'rename'))
  })

  it('ignores a record for another folder (a stale pane id from an older Herdr server)', () => {
    const cwd = tree()
    const other = tree()
    mkdirSync(join(cwd, '.fleet', 'names'), { recursive: true })
    writeFileSync(recordPath(cwd, 'w1:p2'), JSON.stringify({ name: 'smith', pane: 'w1:p2', cwd: other }))
    const { run } = fakeHerdr([{ pane_id: 'w1:p2', agent: 'claude', cwd }])
    assert.equal(readName(cwd, 'w1:p2'), null)
    // the stale record is not used: the agent gets a default name instead (#438)
    assert.match(syncOnce({ env: env(), run, now }), /^named:pane-name-[a-z0-9]+-claude$/)
  })

  it('falls back to the launcher name (FLEET_AGENT_NAME)', () => {
    const cwd = tree()
    const { run } = fakeHerdr([{ pane_id: 'w1:p2', agent: 'codex', cwd }])
    assert.equal(syncOnce({ env: env({ FLEET_AGENT_NAME: 'jones' }), run, now }), 'restored:jones')
    assert.match(syncOnce({ env: env({ FLEET_AGENT_NAME: 'Not A Name' }), run: fakeHerdr([{ pane_id: 'w1:p2', cwd }]).run, now }), /^named:/)
  })

  it('the name it was started with beats an older record for the pane', () => {
    const cwd = tree()
    mkdirSync(join(cwd, '.fleet', 'names'), { recursive: true })
    writeFileSync(recordPath(cwd, 'w1:p2'), JSON.stringify({ name: 'smith', pane: 'w1:p2', cwd }))
    const { run } = fakeHerdr([{ pane_id: 'w1:p2', agent: 'claude', cwd }])
    assert.equal(syncOnce({ env: env({ FLEET_AGENT_NAME: 'jones' }), run, now }), 'restored:jones')
  })

  it('a named seat holder keeps its workspace seat\'s name current; another pane does not', () => {
    const cwd = tree()
    const state = mkdtempSync(join(tmpdir(), 'pane-name-seat-'))
    const file = seatFile({ XDG_STATE_HOME: state })
    writeSeat(file, 'w1', { tree: cwd, pane: 'w1:p2', name: null, flags: ['--role', 'coordinator'] })
    syncOnce({ env: env({ XDG_STATE_HOME: state }), run: fakeHerdr([{ pane_id: 'w1:p2', workspace_id: 'w1', name: 'lead', cwd }]).run, now })
    assert.equal(readSeats(file).w1.name, 'lead')
    syncOnce({ env: env({ XDG_STATE_HOME: state, HERDR_PANE_ID: 'w1:p3' }), run: fakeHerdr([{ pane_id: 'w1:p3', workspace_id: 'w1', name: 'other', cwd }]).run, now })
    assert.equal(readSeats(file).w1.name, 'lead')
  })

  it('session start: an agent Herdr has not detected yet is waited for in the background', async () => {
    const { run } = fakeHerdr([])
    let detached = 0
    assert.equal(await main('session', { env: env(), run, now, detach: () => detached++ }), 'waiting')
    assert.equal(detached, 1)
  })

  it('wait polls until the agent shows up, then restores', async () => {
    const cwd = tree()
    mkdirSync(join(cwd, '.fleet', 'names'), { recursive: true })
    writeFileSync(recordPath(cwd, 'w1:p2'), JSON.stringify({ name: 'smith', pane: 'w1:p2', cwd }))
    let n = 0
    const agents = []
    const { run } = fakeHerdr(() => (++n >= 3 && !agents.length && agents.push({ pane_id: 'w1:p2', agent: 'claude', cwd }), agents))
    let t = 0
    const r = await waitAndSync({ env: env(), run, now: () => t, sleep: async (ms) => (t += ms) })
    assert.equal(r, 'restored:smith')
  })

  it('wait gives up after its time limit', async () => {
    const { run } = fakeHerdr([])
    let t = 0
    assert.equal(await waitAndSync({ env: env(), run, now: () => t, sleep: async (ms) => (t += ms), maxMs: 6000 }), 'unseen')
  })

  it('a Herdr error never throws', () => {
    const run = () => {
      throw new Error('no server')
    }
    assert.equal(syncOnce({ env: env(), run }), 'error')
  })

  it('is registered for Claude Code and Codex at session start and stop', () => {
    for (const f of ['hooks.json', 'codex.json']) {
      const j = JSON.parse(readFileSync(new URL(`../hooks/${f}`, import.meta.url), 'utf8'))
      const cmds = (ev) => j.hooks[ev].flatMap((g) => g.hooks.map((h) => h.command)).join('\n')
      assert.match(cmds('SessionStart'), /pane-name\.mjs" session/, f)
      assert.match(cmds('Stop'), /pane-name\.mjs" stop/, f)
    }
  })

  it('never leaves an agent unnamed: <workspace>-<role>, numbered when taken (#438)', () => {
    const cwd = tree()
    const ws = (label) => (cmd, args) => {
      if (args[0] === 'workspace') return JSON.stringify({ result: { workspaces: [{ workspace_id: 'w1', label }] } })
      throw new Error('unexpected')
    }
    const me = { pane_id: 'w1:p2', workspace_id: 'w1', agent: 'claude', cwd }
    const lo = (v, more = {}) => ({ FLEET_LOADOUT: v, ...more })
    assert.equal(defaultName({ env: lo('coordinator'), me, run: ws('feat-acme') }), 'acme-coordinator')
    assert.equal(defaultName({ env: lo('base', { FLEET_ROLE: 'coordinator' }), me, run: ws('feat-acme') }), 'acme-coordinator')
    assert.equal(defaultName({ env: lo('base+artifact'), me, run: ws('PERSONAL SB') }), 'personal-sb-base')
    assert.equal(defaultName({ env: {}, me, run: ws('feat-acme') }), 'acme-claude')
    const list = [{ pane_id: 'w9:p1', name: 'acme-claude' }, { pane_id: 'w9:p2', name: 'acme-claude-2' }]
    assert.equal(defaultName({ env: {}, me, list, run: ws('feat-acme') }), 'acme-claude-3')
    // its own current name is not "taken"
    assert.equal(defaultName({ env: {}, me, list: [{ ...me, name: 'acme-claude' }], run: ws('feat-acme') }), 'acme-claude')
    // a label that would start with a digit still gives a valid name; Herdr unreachable falls back to the folder
    assert.match(defaultName({ env: {}, me, run: ws('2027 plans') }), /^[a-z][a-z0-9_-]{0,31}$/)
    assert.match(defaultName({ env: {}, me, run: () => { throw new Error('down') } }), /^pane-name-[a-z0-9]+-claude$/)
  })
})
