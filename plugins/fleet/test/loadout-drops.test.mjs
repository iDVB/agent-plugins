import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import { launchDrops, repoEnabledServers, repoSkills } from '../scripts/loadout-drops.mjs'
import { main } from '../scripts/loadout.mjs'
import { repoMcpLines } from '../scripts/loadout-now.mjs'
import { loadLayers, resolveLoadout } from '../scripts/loadout-resolve.mjs'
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
const put = (file, text) => {
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, typeof text === 'string' ? text : JSON.stringify(text))
}
/** A repo that turns on its .mcp.json server and has its own skill (`platform`, frontmatter name `platform`). */
const repoFixture = (settings = { enabledMcpjsonServers: ['docs-server'] }) => {
  const fx = fixture()
  put(join(fx.cwd, '.claude', 'settings.json'), settings)
  put(join(fx.cwd, '.claude', 'skills', 'platform', 'SKILL.md'), '---\nname: platform\ndescription: x\n---\nbody\n')
  return fx
}
const run = async (fx, argv, env = {}) => {
  const err = []
  let spawned = false
  const code = await main(argv, { ...fx, env, inventory: () => INV, out: () => {}, err: (s) => err.push(s), spawn: () => ((spawned = true), 0) })
  return { code, err, spawned }
}

describe('launch notes: what a loadout drops that the repo turns on (#307)', () => {
  it('one stderr line per dropped repo skill, before the launch; the .mcp.json server stays on (#394)', async () => {
    const fx = repoFixture()
    const r = await run(fx, ['exec', 'base', '--', 'claude'])
    assert.equal(r.code, 0)
    assert.ok(r.spawned)
    const notes = r.err.filter((l) => /^loadout base: /.test(l))
    assert.deepEqual(notes, [
      'loadout base: turns off repo skill "platform" (.claude/skills/platform) (add it to the loadout to keep it); FLEET_LAUNCH_NOTES=off hides these lines',
    ])
  })

  it('#394: a line for every .mcp.json server a loadout drops, however it is approved, naming why and the fix', async () => {
    // approved per person through /mcp: not in the repo's settings at all
    const fx = repoFixture({})
    put(join(fx.cwd, 'fleet.config.json'), { loadouts: { never: { mcp: ['docs-server'] } } })
    const r = await run(fx, ['exec', 'base', '--', 'claude'])
    assert.equal(r.code, 0)
    assert.match(r.err.find((l) => /leaves out/.test(l)) ?? '', /^loadout base: leaves out \.mcp\.json server "docs-server": never \(repo\) lists it \(remove it there to keep it\)/)
    const t = repoFixture()
    put(join(t.cwd, 'fleet.config.json'), { loadouts: { catalog: { mcp: { docs: { mcpJson: 'docs-server' } } }, define: { lean: { trim: { mcp: ['docs'] } } } } })
    const lean = await run(t, ['exec', 'lean', '--', 'claude'])
    assert.match(lean.err.find((l) => /leaves out/.test(l)) ?? '', /server "docs-server", which this repo's settings enable: trimmed \(loadout lean\) \(drop that trim, or add mcp:docs to keep it\)/)
  })

  it('quiet when the loadout keeps them, when the repo does not enable the server, and with FLEET_LAUNCH_NOTES=off', async () => {
    assert.deepEqual((await run(repoFixture(), ['exec', 'dev', '--', 'claude'])).err.filter((l) => /leaves out|turns off/.test(l)), [])
    const noServer = await run(repoFixture({}), ['exec', 'base', '--', 'claude'])
    assert.equal(noServer.err.filter((l) => /leaves out/.test(l)).length, 0)
    assert.equal(noServer.err.filter((l) => /turns off/.test(l)).length, 1)
    assert.deepEqual((await run(repoFixture(), ['exec', 'base', '--', 'claude'], { FLEET_LAUNCH_NOTES: 'off' })).err.filter((l) => /leaves out|turns off/.test(l)), [])
  })

  it('reads enableAllProjectMcpServers and disabledMcpjsonServers, local settings last', () => {
    const fx = fixture()
    const mcp = { mcpServers: { a: { url: 'https://a.example.com' }, b: { url: 'https://b.example.com' } } }
    assert.deepEqual(repoEnabledServers(fx.cwd, mcp), [])
    put(join(fx.cwd, '.claude', 'settings.json'), { enableAllProjectMcpServers: true })
    assert.deepEqual(repoEnabledServers(fx.cwd, mcp), ['a', 'b'])
    put(join(fx.cwd, '.claude', 'settings.local.json'), { disabledMcpjsonServers: ['b'] })
    assert.deepEqual(repoEnabledServers(fx.cwd, mcp), ['a'])
  })

  it('a repo skill counts by its folder or its frontmatter name; a server with an unset variable counts as left out', () => {
    const fx = fixture()
    put(join(fx.cwd, '.claude', 'skills', 'tax', 'SKILL.md'), '---\nname: "tax-return"\n---\n')
    put(join(fx.cwd, '.claude', 'skills', 'empty', 'notes.md'), 'no skill here')
    assert.deepEqual(repoSkills(fx.cwd), [{ dir: 'tax', names: ['tax', 'tax-return'] }])
    put(join(fx.cwd, '.claude', 'settings.json'), { enabledMcpjsonServers: ['v'] })
    const lines = launchDrops({
      root: fx.cwd,
      loadout: 'base',
      settings: { allowedMcpServers: [{ serverUrl: 'https://${HOST}/mcp' }], skillOverrides: { 'tax-return': 'off' } },
      mcpJson: { mcpServers: { v: { url: 'https://${HOST}/mcp' } } },
      env: {},
    })
    assert.equal(lines.length, 2)
    assert.match(lines[0], /leaves out \.mcp\.json server "v", which this repo's settings enable: its entry has an unset variable/)
    assert.match(lines[1], /turns off repo skill "tax-return" \(\.claude\/skills\/tax\)/)
    assert.deepEqual(launchDrops({ root: null, loadout: 'base', settings: {}, env: {} }), [])
  })

  it('#394: loadout now has a line for each repo .mcp.json server the loadout leaves out', () => {
    const fx = fixture({ user: null, repo: { never: { mcp: ['docs-server'] } } })
    const mcpJson = { mcpServers: { 'docs-server': { url: 'https://docs.example.com/mcp' }, keep: { url: 'https://k.example.com' }, v: { url: 'https://${HOST}/mcp' } } }
    const r = resolveLoadout(loadLayers(fx), {})
    assert.deepEqual(repoMcpLines(r, mcpJson, {}), [
      'repo mcp "docs-server" (.mcp.json): left out: never (repo) lists it (remove it there to keep it)',
      'repo mcp "v" (.mcp.json): left out: its entry has an unset variable or no url/command (set the variable, or give it a default: ${VAR:-value})',
    ])
    assert.deepEqual(repoMcpLines(r, null, {}), [])
  })
})
