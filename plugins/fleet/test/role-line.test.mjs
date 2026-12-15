import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { roleLine } from '../scripts/hook-gate.mjs'

const BIN = '/x/fleet/bin/loadout'

describe('role line: what to do when the loadout lacks something (#397)', () => {
  it('prints nothing without a loadout, or when the loadout gates the role text off', () => {
    assert.equal(roleLine({}, BIN), '')
    assert.equal(roleLine({ FLEET_LOADOUT: 'base', FLEET_LOADOUT_HOOKS: 'trials' }, BIN), '')
  })

  it('a worker asks its coordinator and never widens itself', () => {
    const line = roleLine({ FLEET_LOADOUT: 'base', FLEET_AGENT_NAME: 'a1', FLEET_COORDINATOR: 'lead', FLEET_SPAWN: '*' }, BIN)
    assert.equal(line, 'Fleet: you are a1, loadout base; coordinator lead. Missing a skill, MCP or plugin? Ask the coordinator; never widen your own.')
    assert.match(roleLine({ FLEET_LOADOUT: 'base', FLEET_ROLE: 'worker' }, BIN), /Ask the coordinator/)
  })

  it('a session that may start agents finds the loadout that has it and starts an agent on it', () => {
    const line = roleLine({ FLEET_LOADOUT: 'coordinator', FLEET_SPAWN: '*' }, BIN)
    assert.match(line, /^Fleet: loadout coordinator\. Loadouts save context/)
    assert.ok(line.includes(`\`${BIN} list --brief\``))
    assert.match(line, /start an agent tab on it and hand it that task; don't refuse/)
  })

  it('any other session tells the person which loadout to start', () => {
    const line = roleLine({ FLEET_LOADOUT: 'base', FLEET_SPAWN: '' }, BIN)
    assert.match(line, /Loadouts save context/)
    assert.ok(line.includes(`\`${BIN} exec base+<that loadout> -- claude\``))
    assert.doesNotMatch(line, /Ask the coordinator/)
  })
})
