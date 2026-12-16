import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { describe, it } from 'node:test'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

import { skillsOffLine } from '../scripts/hook-gate.mjs'

const BOARD = fileURLToPath(new URL('../bin/board', import.meta.url))
const GATE = fileURLToPath(new URL('../scripts/hook-gate.mjs', import.meta.url))
const env = (extra) => {
  const e = { ...process.env, ...extra }
  for (const k of ['FLEET_LOADOUT', 'FLEET_LOADOUT_HOOKS', 'FLEET_AGENT_NAME', 'FLEET_COORDINATOR', 'FLEET_SKILLS_OFF', 'FLEET_ROLE', 'HERDR_PANE_ID']) if (!(k in extra)) delete e[k]
  return e
}

describe('plugin skills switched off by a loadout (#228)', () => {
  it('the session line names each off skill and ignores malformed entries', () => {
    assert.equal(skillsOffLine({}), '')
    assert.equal(skillsOffLine({ FLEET_SKILLS_OFF: '' }), '')
    assert.equal(skillsOffLine({ FLEET_SKILLS_OFF: 'fleet:board' }), "Fleet: fleet:board is off in this repo; use the repo's own skill for that instead.")
    assert.match(skillsOffLine({ FLEET_SKILLS_OFF: 'fleet:board,extras:talk,bad;x,plain' }), /^Fleet: fleet:board, extras:talk are off/)
  })

  it('SessionStart prints it after the role line, and is not gated by the hook list', () => {
    const r = spawnSync('node', [GATE], {
      encoding: 'utf8',
      env: env({ FLEET_LOADOUT: 'base', FLEET_LOADOUT_HOOKS: '', FLEET_SKILLS_OFF: 'fleet:board' }),
    })
    assert.equal(r.stdout.trim(), "Fleet: fleet:board is off in this repo; use the repo's own skill for that instead.")
    // outside a repo: no place, so the address is the bare task
    const both = spawnSync('node', [GATE], { encoding: 'utf8', cwd: tmpdir(), env: env({ FLEET_LOADOUT: 'base', FLEET_AGENT_NAME: 'a1', FLEET_SKILLS_OFF: 'fleet:board' }) })
    const lines = both.stdout.trim().split('\n')
    assert.equal(lines.length, 5, both.stdout) // the four-line role line (#441, #446), then the skills-off line
    assert.equal(lines[0].slice(0, 20), 'Fleet: you are a1, l')
    assert.equal(lines[3].slice(0, 20), 'Messaging: "the coor')
    assert.equal(lines[4].slice(0, 20), 'Fleet: fleet:board i')
  })

  it('bin/board refuses when fleet:board is off and runs otherwise', () => {
    const off = spawnSync('sh', [BOARD, '--help'], { encoding: 'utf8', env: env({ FLEET_SKILLS_OFF: 'extras:talk,fleet:board' }) })
    assert.equal(off.status, 3)
    assert.match(off.stderr, /fleet:board is off in this repo/)
    const other = spawnSync('sh', [BOARD, '--help'], { encoding: 'utf8', env: env({ FLEET_SKILLS_OFF: 'fleet:boards' }) })
    assert.notEqual(other.status, 3)
  })
})
