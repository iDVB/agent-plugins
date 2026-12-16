import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { roleLine } from '../scripts/hook-gate.mjs'

const BIN = '/x/fleet/bin/loadout'

describe('role line: what to do when the loadout lacks something (#397, #441)', () => {
  it('prints nothing without a loadout, or when the loadout gates the role text off', () => {
    assert.equal(roleLine({}, BIN), '')
    assert.equal(roleLine({ FLEET_LOADOUT: 'base', FLEET_LOADOUT_HOOKS: 'trials' }, BIN), '')
  })

  it('every agent, worker or coordinator, adds the layer itself with loadout add', () => {
    const line = roleLine({ FLEET_LOADOUT: 'base', FLEET_AGENT_NAME: 'a1', FLEET_COORDINATOR: 'lead' }, BIN)
    assert.match(line, /^Fleet: you are a1, loadout base; coordinator lead\.\nMissing a skill, MCP or plugin\?/)
    assert.ok(line.includes(`\`${BIN} list --brief\` names the layer;\n\`${BIN} add <layer>\` restarts you with it`), line)
    for (const env of [{ FLEET_LOADOUT: 'base', FLEET_ROLE: 'worker' }, { FLEET_LOADOUT: 'coordinator' }, { FLEET_LOADOUT: 'base', CODEX_THREAD_ID: 't' }]) {
      const l = roleLine(env, BIN)
      assert.ok(l.includes(`${BIN} add <layer>`), l)
      assert.doesNotMatch(l, /Ask the coordinator|never widen/)
    }
  })
})
