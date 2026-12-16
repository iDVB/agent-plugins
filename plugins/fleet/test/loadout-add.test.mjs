import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import { plan, restart, sessionOf } from '../scripts/loadout-add.mjs'
import { main } from '../scripts/loadout.mjs'

/** A fake herdr: records each call; the pane's agent leaves after `/exit`. */
function fakeHerdr({ name = 'feat-x', session = 'sess-from-herdr', waitFails = false, staysAfterExit = false } = {}) {
  const calls = []
  let exited = false
  const herdr = (args) => {
    calls.push(args)
    const [a, b] = args
    if (a === 'agent' && b === 'wait') {
      if (waitFails) throw new Error('timeout')
      return '{}'
    }
    if (a === 'pane' && b === 'run' && args[3] === '/exit') exited = true
    if (a === 'pane' && b === 'get') {
      const agent = exited && !staysAfterExit ? {} : { agent: 'claude', agent_session: { value: session } }
      return JSON.stringify({ result: { pane: { pane_id: args[2], ...agent } } })
    }
    if (a === 'agent' && b === 'list') return JSON.stringify({ result: { agents: [{ pane_id: 'w1:p2', name }] } })
    return '{}'
  }
  return { herdr, calls }
}

const noSleep = async () => {}

describe('loadout add (#441): an agent adds a layer to itself and carries on', () => {
  it('the plan resumes this session by id on <current>+<layer>, same name, role and coordinator', () => {
    const p = plan({ current: 'base', layer: 'artifact', id: 'abc-123', harness: 'claude', name: 'feat-x', role: 'worker', coordinator: 'fleet', bin: '/f/bin/loadout' })
    assert.equal(p.loadout, 'base+artifact')
    assert.match(p.command, /^\/f\/bin\/loadout exec base\+artifact --role worker --coordinator fleet -- claude --resume abc-123 --name feat-x '/)
    assert.match(p.command, /added artifact \(loadout add\)/)
    assert.doesNotMatch(p.command, / -c /)
    const codex = plan({ current: 'base', layer: 'mail', id: 't-1', harness: 'codex', bin: '/f/bin/loadout' })
    assert.match(codex.command, /-- codex resume t-1 '/)
  })

  it('reads the session id from Claude Code or Codex', () => {
    assert.deepEqual(sessionOf({ CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'abc' }), { harness: 'claude', id: 'abc' })
    assert.deepEqual(sessionOf({ CODEX_THREAD_ID: 't-9' }), { harness: 'codex', id: 't-9' })
    assert.equal(sessionOf({ CLAUDE_CODE_SESSION_ID: 'a b' }).id, null)
  })

  it('the helper waits for the turn, types /exit, waits for the agent to leave, then starts the launch in the pane', async () => {
    const { herdr, calls } = fakeHerdr()
    assert.equal(await restart({ pane: 'w1:p2', command: 'LAUNCH' }, { herdr, sleep: noSleep }), 'restarted')
    const steps = calls.map((c) => c.slice(0, 2).join(' ') + (c[1] === 'run' ? ` ${c[3]}` : ''))
    assert.deepEqual(steps.filter((s) => s !== 'pane get'), ['agent wait', 'pane run /exit', 'pane run LAUNCH'])
    assert.deepEqual(calls[0].slice(3), ['--until', 'idle', '--until', 'done', '--timeout', String(30 * 60 * 1000)])
  })

  it('the helper gives up without typing anything when the turn never ends, and never launches over a running agent', async () => {
    const stuck = fakeHerdr({ waitFails: true })
    assert.equal(await restart({ pane: 'w1:p2', command: 'LAUNCH' }, { herdr: stuck.herdr, sleep: noSleep }), 'turn-timeout')
    assert.equal(stuck.calls.some((c) => c[1] === 'run'), false)
    const stays = fakeHerdr({ staysAfterExit: true })
    assert.equal(await restart({ pane: 'w1:p2', command: 'LAUNCH' }, { herdr: stays.herdr, sleep: noSleep, exitMs: 3000 }), 'still-running')
    assert.equal(stays.calls.some((c) => c[3] === 'LAUNCH'), false)
  })

  function fixture() {
    const root = mkdtempSync(join(tmpdir(), 'loadout-add-'))
    const cwd = join(root, 'repo')
    const home = join(root, 'home')
    mkdirSync(join(cwd, '.git'), { recursive: true })
    mkdirSync(home, { recursive: true })
    writeFileSync(join(cwd, 'fleet.config.json'), JSON.stringify({ loadouts: { define: { artifact: { add: { tools: ['Artifact'] } } } } }))
    return { cwd, home }
  }

  async function run(argv, env, extra = {}) {
    const out = []
    const err = []
    const detached = []
    const { herdr } = fakeHerdr()
    const code = await main(argv, { ...fixture(), env, herdr, seats: {}, bin: '/f/bin/loadout', out: (s) => out.push(s), err: (s) => err.push(s), writePlan: (p) => (detached.push(p), '/tmp/plan.json'), detach: () => {}, ...extra })
    return { code, out: out.join('\n'), err: err.join('\n'), plans: detached }
  }

  it('inside Herdr: starts the helper with the plan and tells the agent to end its turn', async () => {
    const r = await run(['add', 'artifact'], { FLEET_LOADOUT: 'base', HERDR_PANE_ID: 'w1:p2', CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'abc' })
    assert.equal(r.code, 0, r.err)
    assert.equal(r.plans.length, 1)
    assert.equal(r.plans[0].pane, 'w1:p2')
    // #445: the Herdr name (feat-x in the fake) is never read back as the session's --name
    assert.match(r.plans[0].command, /exec base\+artifact -- claude --resume abc '/)
    const named = await run(['add', 'artifact'], { FLEET_LOADOUT: 'base', FLEET_AGENT_NAME: 'smith-task', HERDR_PANE_ID: 'w1:p2', CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'abc' })
    assert.match(named.plans[0].command, /-- claude --resume abc --name smith-task '/)
    assert.match(named.out, /Restarting on base\+artifact when this turn ends.*as smith-task/)
  })

  it('loadout restart (#445): the same loadout, role and coordinator, --resume <id>, same pane', async () => {
    const r = await run(['restart'], { FLEET_LOADOUT: 'coordinator+browser', FLEET_ROLE: 'coordinator', HERDR_PANE_ID: 'w1:p2', CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'abc' })
    assert.equal(r.code, 0, r.err)
    assert.equal(r.plans[0].pane, 'w1:p2')
    assert.equal(r.plans[0].loadout, 'coordinator+browser')
    assert.match(r.plans[0].command, /exec coordinator\+browser --role coordinator -- claude --resume abc 'Restarted on loadout coordinator\+browser \(loadout restart\)/)
    assert.doesNotMatch(r.plans[0].command, /--name/)
    assert.match(r.out, /says it restarted/)
    const codex = await run(['restart'], { FLEET_LOADOUT: 'base', HERDR_PANE_ID: 'w1:p2', CODEX_THREAD_ID: 't-1' })
    assert.match(codex.plans[0].command, /exec base -- codex resume t-1 '/)
    const bad = await run(['restart', 'artifact'], { FLEET_LOADOUT: 'base', HERDR_PANE_ID: 'w1:p2', CLAUDE_CODE_SESSION_ID: 'abc' })
    assert.notEqual(bad.code, 0)
    assert.match(bad.err, /usage: loadout restart/)
    assert.equal(bad.plans.length, 0)
  })

  it("#476 resumes this pane's own recorded session, never Herdr's guess; outside Herdr prints the command", async () => {
    // the newest record for this pane wins over a stale environment id
    const asked = []
    const rec = await run(['restart'], { FLEET_LOADOUT: 'base', HERDR_PANE_ID: 'w1:p2', CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'stale' }, { sessionForPane: (p, o) => (asked.push([p, o.harness]), 'mine') })
    assert.match(rec.plans[0].command, /--resume mine '/)
    assert.deepEqual(asked, [['w1:p2', 'claude']])
    // no record and no environment id: refuse (Herdr's sess-from-herdr is never used)
    const none = await run(['add', 'artifact'], { FLEET_LOADOUT: 'base', HERDR_PANE_ID: 'w1:p2', CLAUDECODE: '1' })
    assert.notEqual(none.code, 0)
    assert.equal(none.plans.length, 0)
    const out = await run(['add', 'artifact'], { FLEET_LOADOUT: 'base', CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'abc' })
    assert.equal(out.code, 3)
    assert.equal(out.plans.length, 0)
    assert.match(out.out, /Not inside Herdr[\s\S]*exec base\+artifact -- claude --resume abc/)
  })

  it('refuses an unknown layer, and says so when the layer is already loaded', async () => {
    const bad = await run(['add', 'nope'], { FLEET_LOADOUT: 'base', HERDR_PANE_ID: 'w1:p2', CLAUDE_CODE_SESSION_ID: 'abc' })
    assert.equal(bad.code, 1)
    assert.match(bad.err, /nope/)
    assert.equal(bad.plans.length, 0)
    const have = await run(['add', 'artifact'], { FLEET_LOADOUT: 'base+artifact', HERDR_PANE_ID: 'w1:p2', CLAUDE_CODE_SESSION_ID: 'abc' })
    assert.equal(have.code, 0)
    assert.match(have.out, /already in this session's loadout/)
    assert.equal(have.plans.length, 0)
  })
})
