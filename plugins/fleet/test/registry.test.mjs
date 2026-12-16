// #446: agents are addressed by session id, role and place, resolved live; names are display only.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import { main as msgMain, send, who } from '../scripts/fleet-msg.mjs'
import {
  PRUNE_MS,
  addressOf,
  agentsDir,
  gitInfo,
  liveAgents,
  nameOnce,
  readRegistry,
  recordSelf,
  resolveAddress,
  selfAddress,
  sessionHook,
  whoLines,
  FLEET_VERSION,
} from '../scripts/registry.mjs'
import { roleLine } from '../scripts/hook-gate.mjs'
import { writeSeat, seatFile } from '../scripts/seat.mjs'

const S = (n) => `0000000${n}-0000-4000-8000-00000000000${n}`

/**
 * A machine: main checkout `acme-mono` (branch main) and its worktree `acme-mono-cms` (branch feat-cms), a state dir,
 * and a fake Herdr whose workspaces are w1 "feat-cms" and w2 "ACME MONO" (a label with a space).
 */
function machine() {
  const root = mkdtempSync(join(tmpdir(), 'fleet-reg-'))
  const main = join(root, 'acme-mono')
  mkdirSync(join(main, '.git', 'worktrees', 'cms'), { recursive: true })
  writeFileSync(join(main, '.git', 'HEAD'), 'ref: refs/heads/main\n')
  const cms = join(root, 'acme-mono-cms')
  mkdirSync(cms, { recursive: true })
  writeFileSync(join(cms, '.git'), `gitdir: ${join(main, '.git', 'worktrees', 'cms')}\n`)
  writeFileSync(join(main, '.git', 'worktrees', 'cms', 'HEAD'), 'ref: refs/heads/feat-cms\n')
  const state = join(root, 'state')
  const agents = []
  const calls = []
  const run = (cmd, args) => {
    calls.push([cmd, ...args])
    if (cmd !== 'herdr') return ''
    const [a, b, c, d] = args
    if (a === 'agent' && b === 'list') return JSON.stringify({ result: { agents } })
    if (a === 'workspace' && b === 'list')
      return JSON.stringify({ result: { workspaces: [{ workspace_id: 'w1', label: 'feat-cms' }, { workspace_id: 'w2', label: 'ACME MONO' }] } })
    if (a === 'pane' && b === 'get') return JSON.stringify({ result: { pane: { pane_id: c, workspace_id: c.split(':')[0] } } })
    if (a === 'agent' && b === 'rename') {
      const x = agents.find((y) => y.pane_id === c)
      if (x) x.name = d
      return '{}'
    }
    if (a === 'agent' && b === 'get') {
      const x = agents.find((y) => y.name === c || y.pane_id === c)
      if (!x) throw Object.assign(new Error('nope'), { stderr: 'no such agent' })
      return JSON.stringify({ result: { agent: x } })
    }
    return '{}'
  }
  /** A live agent in Herdr, and (unless rec is false) its session record, written by the SessionStart hook. */
  const add = ({ pane, session, cwd, env = {}, rec = true, name, harness = 'codex' }) => {
    agents.push({ pane_id: pane, workspace_id: pane.split(':')[0], tab_id: pane.replace(':p', ':t'), cwd, agent: harness, agent_status: 'idle', focused: false, agent_session: { kind: 'id', value: session }, ...(name ? { name } : {}) })
    if (rec) recordSelf({ env: { HOME: root, XDG_STATE_HOME: state, HERDR_PANE_ID: pane, ...env }, input: { session_id: session, cwd }, run, now: () => Date.parse('2026-12-15T00:00:00Z') })
  }
  const env = (pane, extra = {}) => ({ HOME: root, XDG_STATE_HOME: state, ...(pane ? { HERDR_PANE_ID: pane } : {}), ...extra })
  const all = (pane) => liveAgents({ run, env: env(pane) })
  return { root, main, cms, state, agents, calls, run, add, env, all }
}

/** The usual scene: in feat-cms a coordinator and two task agents; in the main checkout a coordinator. */
function scene() {
  const m = machine()
  m.add({ pane: 'w1:p1', session: S(1), cwd: m.cms, env: { FLEET_ROLE: 'coordinator', FLEET_LOADOUT: 'coordinator' } })
  m.add({ pane: 'w1:p2', session: S(2), cwd: m.cms, env: { FLEET_ROLE: 'worker', FLEET_AGENT_NAME: 'api-fix', FLEET_LOADOUT: 'base', FLEET_COORDINATOR: 'coordinator@feat-cms' } })
  m.add({ pane: 'w1:p3', session: S(3), cwd: m.cms, env: { FLEET_AGENT_NAME: 'smith-docs', FLEET_LOADOUT: 'base' } })
  m.add({ pane: 'w2:p1', session: S(4), cwd: m.main, env: { FLEET_LOADOUT: 'coordinator+browser' } })
  return m
}

const pick = (m, to, from) => {
  const all = m.all(from)
  return resolveAddress(to, { all, self: all.find((a) => a.pane === from) ?? null, env: m.env(from) })?.pane ?? null
}

describe('registry records (start, resume, compact)', () => {
  it('writes <state>/fleet/agents/<session>.json with who the session is, from its env and Herdr', () => {
    const m = scene()
    const recs = readRegistry(agentsDir(m.env()))
    assert.equal(recs.length, 4)
    const r = JSON.parse(readFileSync(join(m.state, 'fleet', 'agents', `${S(2)}.json`), 'utf8'))
    assert.deepEqual(
      { ...r, at: undefined },
      { session: S(2), harness: 'claude', pane: 'w1:p2', workspace: 'w1', cwd: m.cms, tree: m.cms, branch: 'feat-cms', repo: 'acme-mono', role: 'worker', task: 'api-fix', loadout: 'base', coordinator: 'coordinator@feat-cms', configDir: join(m.root, '.claude'), fleet: FLEET_VERSION, at: undefined },
    )
    assert.equal(recs.find((x) => x.session === S(4)).role, 'coordinator', 'a coordinator loadout is the coordinator role')
    assert.equal(recs.find((x) => x.session === S(3)).role, 'agent')
  })

  it('the SessionStart hook rewrites the same record on resume and compact (a resume in another pane moves it)', () => {
    const m = machine()
    const env = m.env('w1:p1', { FLEET_AGENT_NAME: 'smith-a', CLAUDECODE: '1' })
    for (const source of ['startup', 'compact']) sessionHook({ env, input: { session_id: S(1), source, cwd: m.cms }, run: m.run, detach: () => {} })
    sessionHook({ env: { ...env, HERDR_PANE_ID: 'w1:p7' }, input: { session_id: S(1), source: 'resume', cwd: m.cms }, run: m.run, detach: () => {} })
    const recs = readRegistry(agentsDir(m.env()))
    assert.equal(recs.length, 1)
    assert.equal(recs[0].pane, 'w1:p7')
    assert.equal(recs[0].task, 'smith-a')
    // no session id anywhere: nothing written
    assert.equal(recordSelf({ env: m.env('w1:p1', { CLAUDECODE: '1' }), input: {}, run: m.run }), null)
    // the env's session id when the hook input has none (Codex thread id)
    assert.equal(recordSelf({ env: m.env(null, { CODEX_THREAD_ID: 'th-9' }), input: { cwd: m.cms }, run: m.run }).harness, 'codex')
  })

  it('prunes old records Herdr no longer shows; keeps live and recent ones', () => {
    const m = scene()
    const dir = agentsDir(m.env())
    writeFileSync(join(dir, 'gone.json'), JSON.stringify({ session: 'gone', at: '2026-01-01T00:00:00Z' }))
    writeFileSync(join(dir, 'fresh.json'), JSON.stringify({ session: 'fresh', at: new Date(Date.now() - 1000).toISOString() }))
    recordSelf({ env: m.env('w1:p1', { CLAUDECODE: '1' }), input: { session_id: S(1), cwd: m.cms }, run: m.run, now: () => Date.parse('2026-12-15T00:00:00Z') + PRUNE_MS / 2 })
    const left = readdirSync(dir).sort()
    assert.ok(!left.includes('gone.json'))
    assert.ok(left.includes('fresh.json'))
    assert.ok(left.includes(`${S(4)}.json`), 'a live session is never pruned')
  })

  it('gitInfo reads tree, branch and repo from the files, worktree or main checkout', () => {
    const m = machine()
    assert.deepEqual(gitInfo(join(m.cms)), { tree: m.cms, branch: 'feat-cms', repo: 'acme-mono' })
    mkdirSync(join(m.main, 'sub'))
    assert.deepEqual(gitInfo(join(m.main, 'sub')), { tree: m.main, branch: 'main', repo: 'acme-mono' })
  })
})

describe('addresses (#446)', () => {
  it('coordinator@<place> by workspace label, branch, tree folder with or without the repo prefix, any case', () => {
    const m = scene()
    for (const to of ['coordinator@feat-cms', 'coordinator@FEAT-CMS', 'coordinator@acme-mono-cms', 'coordinator@cms'])
      assert.equal(pick(m, to, 'w1:p2'), 'w1:p1', to)
    assert.equal(pick(m, 'coordinator@acme-mono', 'w1:p2'), 'w2:p1')
    assert.equal(pick(m, 'coordinator@main', 'w1:p2'), 'w2:p1')
  })

  it('a plain <place> is its coordinator; `coordinator` alone is your own', () => {
    const m = scene()
    assert.equal(pick(m, 'feat-cms', 'w2:p1'), 'w1:p1')
    assert.equal(pick(m, 'cms', 'w2:p1'), 'w1:p1')
    assert.equal(pick(m, 'acme-mono', 'w1:p1'), 'w2:p1')
    assert.equal(pick(m, 'coordinator', 'w1:p3'), 'w1:p1')
    assert.equal(pick(m, 'coordinator', 'w2:p1'), 'w2:p1')
    assert.throws(() => pick(m, 'coordinator', undefined), /needs to know where you are/)
  })

  it('<task>@<place>, a bare <task> when unique, a pane id, a session id', () => {
    const m = scene()
    assert.equal(pick(m, 'api-fix@feat-cms', 'w2:p1'), 'w1:p2')
    assert.equal(pick(m, 'smith-docs@cms', 'w2:p1'), 'w1:p3')
    assert.equal(pick(m, 'api-fix', 'w2:p1'), 'w1:p2')
    assert.equal(pick(m, 'w1:p3', 'w2:p1'), 'w1:p3')
    assert.equal(pick(m, S(2), 'w2:p1'), 'w1:p2')
  })

  it('several matches: an error listing them; zero: an error naming the live places', () => {
    const m = scene()
    m.add({ pane: 'w2:p2', session: S(5), cwd: m.main, env: { FLEET_AGENT_NAME: 'api-fix' } })
    assert.throws(() => pick(m, 'api-fix', 'w1:p1'), (e) => e.code === 1 && /api-fix matches 2 live agents: api-fix in feat-cms .*pane w1:p2.*; api-fix in main .*pane w2:p2/.test(e.message))
    assert.equal(pick(m, 'api-fix@cms', 'w1:p1'), 'w1:p2', 'a place settles it')
    assert.throws(() => pick(m, 'coordinator@nowhere', 'w1:p1'), /no live agent at "nowhere". Live places: acme-mono, acme-mono-cms, feat-cms, main/)
    assert.throws(() => pick(m, 'ghost@feat-cms', 'w1:p1'), /feat-cms has no live agent with task ghost/)
    assert.throws(() => pick(m, 'w9:p9', 'w1:p1'), /no live agent for w9:p9/)
    assert.equal(pick(m, 'nobody', 'w1:p1'), null, 'an unknown word falls through to the Herdr name lookup')
    // two coordinators in one place: the seat holder wins; with no seat, an error lists both
    m.add({ pane: 'w1:p4', session: S(6), cwd: m.cms, env: { FLEET_ROLE: 'coordinator' } })
    assert.throws(() => pick(m, 'feat-cms', 'w2:p1'), /matches 2 live agents/)
    writeSeat(seatFile(m.env()), 'w1', { tree: m.cms, pane: 'w1:p4', flags: [] })
    assert.equal(pick(m, 'feat-cms', 'w2:p1'), 'w1:p4')
  })

  it('#445: a coordinator whose Herdr name drifted to a helper\'s is still coordinator@<place>; names are never read back', () => {
    const m = machine()
    // the reported case: a CMS coordinator came back named "side-task", like the helper tab next to it
    m.add({ pane: 'w1:p1', session: S(1), cwd: m.cms, name: 'side-task', env: { FLEET_ROLE: 'coordinator' } })
    m.add({ pane: 'w1:p2', session: S(2), cwd: m.cms, name: 'side-task', env: { FLEET_AGENT_NAME: 'side-task' } })
    assert.equal(pick(m, 'coordinator@feat-cms', 'w1:p2'), 'w1:p1')
    assert.equal(pick(m, 'side-task@feat-cms', 'w1:p1'), 'w1:p2')
    assert.equal(pick(m, 'side-task', 'w1:p1'), 'w1:p2', 'the task, not the drifted Herdr name')
    // a coordinator started before 0.42.0 (no record) that holds the seat is still found
    const old = machine()
    old.add({ pane: 'w1:p1', session: S(1), cwd: old.cms, rec: false, name: 'whatever' })
    writeSeat(seatFile(old.env()), 'w1', { tree: old.cms, pane: 'w1:p1', flags: [] })
    assert.equal(pick(old, 'coordinator@feat-cms', undefined), 'w1:p1')
  })

  it('addressOf: the reply address that resolves back to the agent', () => {
    const m = scene()
    const all = m.all('w1:p1')
    const at = (p) => addressOf(all.find((a) => a.pane === p), all, { env: m.env() })
    assert.equal(at('w1:p1'), 'coordinator@feat-cms')
    assert.equal(at('w1:p2'), 'api-fix@feat-cms')
    // "ACME MONO" has a space: the branch is next, then the folder
    assert.equal(at('w2:p1'), 'coordinator@main')
  })
})

/**
 * #452: the scene plus a second repo's main checkout `zeta-mono` (branch main too) in workspace w3 "ZETA_MONO", its
 * coordinator holding that seat, and acme's holding w2's. `run` answers for w3 as well.
 */
function twoMains() {
  const m = scene()
  const zeta = join(m.root, 'zeta-mono')
  mkdirSync(join(zeta, '.git'), { recursive: true })
  writeFileSync(join(zeta, '.git', 'HEAD'), 'ref: refs/heads/main\n')
  const base = m.run
  m.run = (cmd, args) => {
    if (cmd === 'herdr' && args[0] === 'workspace' && args[1] === 'list')
      return JSON.stringify({ result: { workspaces: [{ workspace_id: 'w1', label: 'feat-cms' }, { workspace_id: 'w2', label: 'ACME MONO' }, { workspace_id: 'w3', label: 'ZETA_MONO' }] } })
    return base(cmd, args)
  }
  m.all = (pane) => liveAgents({ run: m.run, env: m.env(pane) })
  m.add({ pane: 'w3:p1', session: S(5), cwd: zeta, env: { FLEET_LOADOUT: 'coordinator' } })
  writeSeat(seatFile(m.env()), 'w2', { tree: m.main, pane: 'w2:p1', flags: [] })
  writeSeat(seatFile(m.env()), 'w3', { tree: zeta, pane: 'w3:p1', flags: [] })
  return { ...m, zeta }
}

describe("an agent's own address is the one who prints (#452)", () => {
  it('two main checkouts in different repos get distinct addresses that resolve; never the shared branch', () => {
    const m = twoMains()
    const all = m.all('w3:p1')
    const at = (p) => addressOf(all.find((a) => a.pane === p), all, { env: m.env() })
    assert.equal(at('w2:p1'), 'coordinator@acme-mono', 'a label with a space is skipped; main is shared, so the tree folder')
    assert.equal(at('w3:p1'), 'coordinator@ZETA_MONO')
    assert.equal(pick(m, 'coordinator@acme-mono', 'w3:p1'), 'w2:p1')
    assert.equal(pick(m, 'coordinator@ZETA_MONO', 'w2:p1'), 'w3:p1')
    assert.throws(() => pick(m, 'coordinator@main', 'w2:p1'), /matches 2 live agents/)
    // the tree on a unique branch keeps its address
    assert.equal(at('w1:p1'), 'coordinator@feat-cms')
    assert.equal(at('w1:p2'), 'api-fix@feat-cms')
  })

  it('the role line, restart address and who agree for each coordinator', () => {
    const m = twoMains()
    const lines = whoLines(m.all('w2:p1'), { account: () => null })
    for (const [pane, cwd, want] of [['w2:p1', m.main, 'coordinator@acme-mono'], ['w3:p1', m.zeta, 'coordinator@ZETA_MONO'], ['w1:p1', m.cms, 'coordinator@feat-cms']]) {
      const env = m.env(pane, { FLEET_LOADOUT: 'coordinator' })
      assert.equal(selfAddress({ coordinator: true, task: null, cwd, env, run: m.run }), want)
      assert.match(roleLine(env, '/x/loadout', { cwd, run: m.run, home: m.root }), new RegExp(`^Fleet: you are ${want}, loadout coordinator\\.`))
      assert.ok(lines.some((l) => l.startsWith(`${want}  coordinator`)), lines.join('\n'))
    }
  })

  it('a session Herdr does not list yet gets the address it will have once it does', () => {
    const m = twoMains()
    m.agents.splice(m.agents.findIndex((a) => a.pane_id === 'w3:p1'), 1)
    assert.equal(selfAddress({ coordinator: true, task: null, cwd: m.zeta, env: m.env('w3:p1'), run: m.run }), 'coordinator@ZETA_MONO')
    // outside Herdr: the checkout alone (branch, else folder)
    assert.equal(selfAddress({ coordinator: true, task: null, cwd: m.zeta, env: m.env(), run: m.run }), 'coordinator@main')
    assert.equal(selfAddress({ coordinator: false, task: null, cwd: m.zeta, env: m.env('w3:p1'), run: m.run }), null)
  })

  it('the reply envelope carries the same address', async () => {
    const m = twoMains()
    await send({ to: 'coordinator@acme-mono', text: 'hi', run: m.run, env: m.env('w3:p1'), dirs: [] })
    const q = m.calls.filter((c) => c[0] === 'codex').at(-1)
    assert.match(q[5], /^\[fleet-msg from coordinator@ZETA_MONO \(codex, session [^)]+\); reply: fleet-msg send coordinator@ZETA_MONO "<text>"\]\nhi$/)
  })
})

describe('fleet-msg with addresses', () => {
  it('sends by address, delivers by session id, and the envelope carries the reply address and session', async () => {
    const m = scene()
    await send({ to: 'coordinator@cms', text: 'done', run: m.run, env: m.env('w1:p2'), dirs: [] })
    const q = m.calls.find((c) => c[0] === 'codex')
    assert.deepEqual(q.slice(1, 4), ['queue', '--thread', S(1)])
    assert.match(q[5], new RegExp(`^\\[fleet-msg from api-fix@feat-cms \\(codex, session ${S(2)}\\); reply: fleet-msg send api-fix@feat-cms "<text>"\\]\\ndone$`))
  })

  it('zero and several matches exit 1 with the error; an old Herdr name still works', async () => {
    const m = scene()
    m.agents.push({ pane_id: 'w1:p9', workspace_id: 'w1', cwd: m.cms, agent: 'codex', name: 'legacy-x', agent_session: { kind: 'id', value: 'th-legacy' } })
    await send({ to: 'legacy-x', text: 'hi', run: m.run, env: m.env('w1:p2'), dirs: [] })
    assert.ok(m.calls.some((c) => c[0] === 'codex' && c[3] === 'th-legacy'))
    await assert.rejects(send({ to: 'nobody', text: 'hi', run: m.run, env: m.env('w1:p2'), dirs: [] }), { code: 1, message: /unknown agent "nobody". Live places: .*feat-cms.*fleet-msg who/ })
    await assert.rejects(send({ to: 'coordinator@nowhere', text: 'hi', run: m.run, env: m.env('w1:p2'), dirs: [] }), { code: 1, message: /Live places/ })
  })

  it('fleet who lists each live agent: address, role or task, place, harness, loadout, pane, session', () => {
    const m = scene()
    m.agents.push({ pane_id: 'w2:p9', workspace_id: 'w2', cwd: m.main, agent: 'claude', name: 'old-one', agent_session: { kind: 'id', value: S(9) } })
    const lines = who({ run: m.run, env: m.env('w1:p1') }).split('\n')
    assert.equal(lines.length, 5)
    assert.match(lines[0], new RegExp(`^coordinator@feat-cms  coordinator  ·  feat-cms  ·  codex coordinator  ·  pane w1:p1  ·  session ${S(1)}$`))
    assert.match(lines[1], /^api-fix@feat-cms  worker · task api-fix  · /)
    assert.match(lines[4], /^old-one  agent · no record/)
    const j = JSON.parse(who({ run: m.run, env: m.env('w1:p1'), json: true }))
    assert.deepEqual(j[2], { address: 'smith-docs@feat-cms', session: S(3), role: 'agent', task: 'smith-docs', place: { workspace: 'feat-cms', branch: 'feat-cms', tree: m.cms }, harness: 'codex', loadout: 'base', account: null, configDir: null, pane: 'w1:p3', name: null })
  })

  it('the CLI runs who, and exits 1 on an ambiguous address', async () => {
    const m = scene()
    m.add({ pane: 'w2:p2', session: S(5), cwd: m.main, env: { FLEET_AGENT_NAME: 'api-fix' } })
    const out = []
    const w = [process.stdout.write, process.stderr.write]
    process.stdout.write = process.stderr.write = (s) => (out.push(String(s)), true)
    try {
      assert.equal(await msgMain(['who'], m.env('w1:p1'), { run: m.run }), 0)
      assert.equal(await msgMain(['send', 'api-fix', 'hi'], m.env('w1:p1'), { run: m.run, dirs: [] }), 1)
    } finally {
      ;[process.stdout.write, process.stderr.write] = w
    }
    assert.match(out.join(''), /coordinator@feat-cms[\s\S]*matches 2 live agents/)
  })
})

describe('display names: set once, never repaired', () => {
  it('names an unnamed agent and its tab after its task, a coordinator after its place; leaves a named one alone', () => {
    const m = scene()
    assert.equal(nameOnce({ env: m.env('w1:p2'), run: m.run }), 'named:api-fix')
    assert.ok(m.calls.some((c) => c.join(' ') === 'herdr tab rename w1:t2 api-fix'))
    assert.equal(nameOnce({ env: m.env('w1:p1'), run: m.run }), 'named:feat-cms')
    assert.equal(nameOnce({ env: m.env('w2:p1'), run: m.run }), 'named:main')
    // a person renamed it: kept
    m.agents.find((a) => a.pane_id === 'w1:p3').name = 'my-label'
    assert.equal(nameOnce({ env: m.env('w1:p3'), run: m.run }), 'kept')
    assert.equal(nameOnce({ env: m.env(), run: m.run }), 'outside')
  })

  it('the SessionStart hook waits in the background when Herdr does not show the agent yet', () => {
    const m = machine()
    let detached = 0
    const r = sessionHook({ env: m.env('w1:p1', { CLAUDECODE: '1' }), input: { session_id: S(1), cwd: m.cms }, run: m.run, detach: () => detached++ })
    assert.equal(r, 'unseen')
    assert.equal(detached, 1)
    assert.ok(existsSync(join(agentsDir(m.env()), `${S(1)}.json`)), 'the record is written at once')
  })
})

it("#476 sessionForPane: the newest record for the pane and harness", async () => {
  const { mkdtempSync, mkdirSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { sessionForPane } = await import('../scripts/registry.mjs')
  const root = mkdtempSync(join(tmpdir(), 'pane-sess-'))
  const dir = join(root, 'fleet', 'agents')
  mkdirSync(dir, { recursive: true })
  const put = (session, pane, at, harness = 'claude') => writeFileSync(join(dir, `${session}.json`), JSON.stringify({ session, pane, at, harness }))
  put('old', 'w1:p6', '2026-12-16T17:01:00Z')
  put('new', 'w1:p6', '2026-12-16T18:16:00Z')
  put('other', 'w1:p7', '2026-12-16T19:00:00Z')
  put('cdx', 'w1:p6', '2026-12-16T20:00:00Z', 'codex')
  const env = { XDG_STATE_HOME: root }
  assert.equal(sessionForPane('w1:p6', { harness: 'claude', env }), 'new')
  assert.equal(sessionForPane('w1:p6', { harness: 'codex', env }), 'cdx')
  assert.equal(sessionForPane('w1:p9', { env }), null)
  assert.equal(sessionForPane(null, { env }), null)
})
