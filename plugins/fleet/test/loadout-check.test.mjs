import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { main } from '../scripts/loadout.mjs'
import { fixture } from './loadout-resolve.test.mjs'

const run = async (fx, args, extra = {}) => {
  const out = []
  const code = await main(['check', ...args], { ...fx, out: (s) => out.push(...s.split('\n')), err: () => {}, ...extra })
  return { code, out }
}
const inv = (mcp) => ({ mcp, skills: [], plugins: [], installed: [], version: 'test', at: 'now' })
const slack = (connector) => ({
  always: { add: { mcp: ['slack'] } },
  catalog: { mcp: { slack: { match: { serverUrl: 'https://slack.example.com/*' }, ...(connector ? { connector: true } : {}) } } },
})

describe('loadout check (CI gate)', () => {
  it('without an inventory (--ci or CI set) runs the static checks, says what it skipped, exits 0 when clean', async () => {
    const fx = fixture({ user: {}, repo: {} })
    for (const [args, env] of [[['--ci'], {}], [[], { CI: 'true' }]]) {
      const r = await run({ ...fx, env }, args, { checkInventory: () => assert.fail('no inventory in CI') })
      assert.equal(r.code, 0, r.out.join('\n'))
      assert.ok(r.out.includes('skipped: connector flags, skills present, plugins installed, mcp servers matched (CI: no inventory)'))
      assert.equal(r.out.at(-1), 'ok: static checks pass')
    }
  })

  it('fails on unknown keys, unknown loadouts and names that match nothing', async () => {
    const fx = fixture({ user: {}, repo: { bogus: 1, roles: { worker: 'ghost' }, define: { x: { add: { mcp: ['nowhere'] } } } } })
    const r = await run(fx, ['--ci'])
    assert.equal(r.code, 1)
    assert.ok(r.out.some((l) => /^error: .*unknown key "bogus"/.test(l)), r.out.join('\n'))
    assert.ok(r.out.some((l) => /^error: repo\.roles\.worker: unknown loadout "ghost"/.test(l)))
    assert.ok(r.out.some((l) => /^error: x: mcp "nowhere" is in no catalog/.test(l)))
    assert.match(r.out.at(-1), /^check: \d+ problem\(s\)$/)
  })

  it('fails on a catalog entry that matches a claude.ai connector but lacks "connector": true', async () => {
    const bad = await run(fixture({ user: slack(false), repo: {} }), [], { checkInventory: () => inv([{ name: 'claude.ai Slack', source: 'claude.ai' }]) })
    assert.equal(bad.code, 1)
    assert.ok(bad.out.some((l) => l.startsWith('error: user.catalog.mcp.slack matches the connector "claude.ai Slack" but lacks "connector": true')), bad.out.join('\n'))
    const good = await run(fixture({ user: slack(true), repo: {} }), [], { checkInventory: () => inv([{ name: 'claude.ai Slack', source: 'claude.ai' }]) })
    assert.ok(!good.out.some((l) => /lacks "connector"/.test(l)), good.out.join('\n'))
    // a plain server of the same name is no connector
    const plain = await run(fixture({ user: slack(false), repo: {} }), [], { checkInventory: () => inv([{ name: 'slack', source: 'user' }]) })
    assert.ok(!plain.out.some((l) => /lacks "connector"/.test(l)))
  })

  it('a missing plugin fails only when a session here gets it (default or a roles loadout), else it is a warning', async () => {
    const user = { catalog: { plugins: { extra: 'extra@example', core: 'core@example' } } }
    const optional = { define: { opt: { add: { plugins: ['extra'] } } } }
    const r1 = await run(fixture({ user, repo: optional }), [], { checkInventory: () => inv([]) })
    assert.ok(r1.out.includes('warning: plugin "extra" is not installed'), r1.out.join('\n'))
    assert.ok(!r1.out.some((l) => /^error: plugin "extra"/.test(l)))
    for (const repo of [{ ...optional, use: 'opt' }, { ...optional, roles: { worker: 'opt' } }, { add: { plugins: ['extra'] } }]) {
      const r = await run(fixture({ user, repo }), [], { checkInventory: () => inv([]) })
      assert.ok(r.out.includes('error: plugin "extra" is not installed'), `${JSON.stringify(repo)}\n${r.out.join('\n')}`)
      assert.equal(r.code, 1)
    }
  })

  it('no cached inventory: static checks only, and it says how to get one', async () => {
    const r = await run(fixture({ user: {}, repo: {} }), [], { checkInventory: () => null })
    assert.ok(r.out.some((l) => /^skipped: .*no cached inventory; run `loadout inventory` first/.test(l)))
  })
})
