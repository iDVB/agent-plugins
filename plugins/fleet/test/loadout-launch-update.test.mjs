/** #483: `loadout exec` checks for a plugin update before it starts the session, and the session gets its env. */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { main } from '../scripts/loadout.mjs'
import { fixture } from './loadout-resolve.test.mjs'

const INV = {
  version: '9.9.9',
  at: '2026-01-01T00:00:00Z',
  tools: ['Bash', 'Read'],
  skills: ['platform', 'whatnow', 'fleet:fleet'],
  plugins: [{ name: 'fleet', id: 'fleet@market', path: null }],
  installed: [],
  mcp: [{ name: 'docs-server', source: 'project', status: 'connected' }],
}

describe('loadout exec: update before launch (#483)', () => {
  it('runs the check before spawning claude, for this harness, and launches with its env', async () => {
    const fx = fixture()
    const order = []
    const seen = []
    const code = await main(['exec', 'dev', '--', 'claude', '--resume', 'abc'], {
      ...fx,
      inventory: () => INV,
      env: { ...fx.env, FLEET_ACCOUNT: 'keep' },
      launchUpdate: async (o) => {
        order.push('check')
        seen.push(o.harness)
        o.onLine('fleet: updated guard 1 → 2')
        return { lines: [], updated: true, env: { ...o.env, FLEET_LAUNCH_CHECKED: '42' } }
      },
      note: (l) => order.push(l),
      spawn: (cmd, args, env) => (order.push(`spawn ${cmd} ${env.FLEET_LAUNCH_CHECKED}`), 0),
      out: () => {},
      err: () => {},
    })
    assert.equal(code, 0)
    assert.deepEqual(seen, ['claude'])
    assert.deepEqual(order, ['check', 'fleet: updated guard 1 → 2', 'spawn claude 42'])
  })

  it('a check that throws never blocks the launch', async () => {
    const fx = fixture()
    const notes = []
    let spawned = false
    const code = await main(['exec', 'dev', '--', 'claude'], {
      ...fx,
      inventory: () => INV,
      env: { ...fx.env, FLEET_ACCOUNT: 'keep' },
      launchUpdate: async () => {
        throw new Error('boom')
      },
      note: (l) => notes.push(l),
      spawn: () => ((spawned = true), 0),
      out: () => {},
      err: () => {},
    })
    assert.equal(code, 0)
    assert.ok(spawned)
    assert.match(notes.join('\n'), /plugin update check skipped \(boom\)/)
  })
})
