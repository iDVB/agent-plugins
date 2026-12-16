import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import { roleLine } from '../scripts/hook-gate.mjs'

const BIN = '/x/fleet/bin/loadout'
// outside any repo, with no seats: the address is the bare role or task
const OUT = { cwd: tmpdir(), seats: {} }
// no Herdr answers: the address comes from the checkout alone
const NO_HERDR = () => {
  throw new Error('no herdr')
}

/** A checkout on branch `feat-cms`. */
function tree() {
  const dir = mkdtempSync(join(tmpdir(), 'role-line-'))
  mkdirSync(join(dir, '.git'))
  writeFileSync(join(dir, '.git', 'HEAD'), 'ref: refs/heads/feat-cms\n')
  return dir
}

describe('role line: what to do when the loadout lacks something (#397, #441)', () => {
  it('prints nothing without a loadout, or when the loadout gates the role text off', () => {
    assert.equal(roleLine({}, BIN, OUT), '')
    assert.equal(roleLine({ FLEET_LOADOUT: 'base', FLEET_LOADOUT_HOOKS: 'trials' }, BIN, OUT), '')
  })

  it('every agent, worker or coordinator, adds the layer itself with loadout add', () => {
    const line = roleLine({ FLEET_LOADOUT: 'base', FLEET_AGENT_NAME: 'a1', FLEET_COORDINATOR: 'lead' }, BIN, OUT)
    assert.match(line, /^Fleet: you are a1, loadout base; coordinator lead\.\nMissing a skill, MCP or plugin\?/)
    assert.ok(line.includes(`\`${BIN} list --brief\` names the layer;\n\`${BIN} add <layer>\` restarts you with it`), line)
    for (const env of [{ FLEET_LOADOUT: 'base', FLEET_ROLE: 'worker' }, { FLEET_LOADOUT: 'coordinator' }, { FLEET_LOADOUT: 'base', CODEX_THREAD_ID: 't' }]) {
      const l = roleLine(env, BIN, OUT)
      assert.ok(l.includes(`${BIN} add <layer>`), l)
      assert.doesNotMatch(l, /Ask the coordinator|never widen/)
    }
  })
})

describe('role line states role@place (#449)', () => {
  it('a coordinator is coordinator@<place>, never an inherited task name', () => {
    const cwd = tree()
    const l = roleLine({ FLEET_LOADOUT: 'coordinator', FLEET_ROLE: 'coordinator', FLEET_AGENT_NAME: 'side-task' }, BIN, { cwd, seats: {} })
    assert.match(l, /^Fleet: you are coordinator@feat-cms, loadout coordinator\./)
    assert.doesNotMatch(l, /side-task/)
  })

  it('the seat holder is a coordinator too, on whatever loadout it started; a worker never is', () => {
    const cwd = tree()
    const seats = { w1: { pane: 'w1:p1', tree: cwd } }
    const l = roleLine({ FLEET_LOADOUT: 'base', FLEET_AGENT_NAME: 'side-task', HERDR_PANE_ID: 'w1:p1' }, BIN, { cwd, seats, run: NO_HERDR })
    assert.match(l, /^Fleet: you are coordinator@feat-cms, loadout base\./)
    const w = roleLine({ FLEET_LOADOUT: 'base', FLEET_ROLE: 'worker', FLEET_AGENT_NAME: 'api-fix', HERDR_PANE_ID: 'w1:p1' }, BIN, { cwd, seats, run: NO_HERDR })
    assert.match(w, /^Fleet: you are api-fix@feat-cms, loadout base\./)
  })

  it('an agent with a task is <task>@<place>; one without says no name', () => {
    const cwd = tree()
    assert.match(roleLine({ FLEET_LOADOUT: 'base', FLEET_AGENT_NAME: 'api-fix' }, BIN, { cwd, seats: {} }), /^Fleet: you are api-fix@feat-cms, loadout base\./)
    assert.match(roleLine({ FLEET_LOADOUT: 'base' }, BIN, { cwd, seats: {} }), /^Fleet: loadout base\./)
  })
})
