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
    assert.ok(line.includes('`claude -l +<that loadout>`'), line)
    assert.doesNotMatch(line, /Ask the coordinator/)
  })

  it('names the short launcher form (#396): a coordinator learns its restart command; Codex keeps loadout exec', () => {
    const coord = roleLine({ FLEET_LOADOUT: 'coordinator', FLEET_SPAWN: '*' }, BIN)
    assert.ok(coord.includes('Restart this session as itself: `claude -l coordinator -c`'), coord)
    const codex = roleLine({ FLEET_LOADOUT: 'base', CODEX_THREAD_ID: 't' }, BIN)
    assert.ok(codex.includes(`\`${BIN} exec +<that loadout> -- codex\``), codex)
  })
})
