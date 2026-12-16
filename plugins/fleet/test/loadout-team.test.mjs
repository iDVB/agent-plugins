// #395: team repos. The repo is the only source of truth; doctor flags user-layer items naming the repo's own things;
// `setup team` installs the repo's plugins at user scope once per machine.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { installRepoPlugins, marketSource, missingRepoPlugins, repoFacts, teamWarnings } from '../scripts/loadout-team.mjs'

function repo({ team = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'team-'))
  writeFileSync(join(root, 'fleet.config.json'), JSON.stringify({ ...(team ? { team: true } : {}) }))
  writeFileSync(join(root, '.mcp.json'), JSON.stringify({ mcpServers: { 'acme-hub': {} } }))
  mkdirSync(join(root, '.claude', 'skills', 'acme-deploy'), { recursive: true })
  mkdirSync(join(root, '.agents', 'skills', 'acme-board'), { recursive: true })
  writeFileSync(
    join(root, '.claude', 'settings.json'),
    JSON.stringify({
      enabledPlugins: { 'fleet@fleetmkt': true, 'acme-tools@acme': true, 'off@acme': false },
      extraKnownMarketplaces: { acme: { source: { source: 'github', repo: 'acme/plugins' } } },
    }),
  )
  return root
}

const loaded = (root, user, defs = []) => ({ files: { repo: join(root, 'fleet.config.json') }, layers: { user }, defs: new Map(defs) })

test('repoFacts reads the repo own servers, skills, enabled plugins and marketplaces', () => {
  const f = repoFacts(repo())
  assert.equal(f.team, true)
  assert.deepEqual(f.mcp, ['acme-hub'])
  assert.deepEqual(f.skills.sort(), ['acme-board', 'acme-deploy'])
  assert.deepEqual(f.plugins, ['fleet@fleetmkt', 'acme-tools@acme'])
  assert.equal(marketSource(f.markets.acme), 'acme/plugins')
})

test('doctor flags user-layer items that name the repo own things, only in a team repo', () => {
  const root = repo()
  const user = {
    always: { add: { mcp: ['acme-hub'], plugins: ['acme-tools'], skills: ['personal-notes'] } },
    catalog: { mcp: { hub: { mcpJson: 'acme-hub' } } },
  }
  const w = teamWarnings(loaded(root, user, [['ops', { layer: 'user', def: { add: { skills: ['acme-deploy=name-only'] } } }]]), repoFacts(root))
  assert.equal(w.length, 4, w.join('\n'))
  assert.ok(w.some((l) => l.includes('user always.add.mcp') && l.includes('"acme-hub"')))
  assert.ok(w.some((l) => l.includes('user loadout ops.add.skills') && l.includes('"acme-deploy"')))
  assert.ok(w.some((l) => l.includes("user catalog's mcp \"hub\"")))
  assert.ok(!w.some((l) => l.includes('personal-notes')))
  const personal = repo({ team: false })
  assert.deepEqual(teamWarnings(loaded(personal, user), repoFacts(personal)), [])
})

test('missing repo plugins: only user-scope installs count; the fleet marketplace is skipped', () => {
  const root = repo()
  const cfg = mkdtempSync(join(tmpdir(), 'cfg-'))
  mkdirSync(join(cfg, 'plugins'))
  writeFileSync(join(cfg, 'plugins', 'installed_plugins.json'), JSON.stringify({ plugins: { 'acme-tools@acme': [{ scope: 'local', projectPath: '/x' }] } }))
  assert.deepEqual(missingRepoPlugins(repoFacts(root), cfg, { skip: ['fleetmkt'] }), ['acme-tools@acme'])
  writeFileSync(join(cfg, 'plugins', 'installed_plugins.json'), JSON.stringify({ plugins: { 'acme-tools@acme': [{ scope: 'user' }] } }))
  assert.deepEqual(missingRepoPlugins(repoFacts(root), cfg, { skip: ['fleetmkt'] }), [])
})

test('install adds the marketplace once, then installs at user scope', () => {
  const calls = []
  const run = (bin, args) => (calls.push(args.join(' ')), { status: 0, stdout: '', stderr: '' })
  const lines = installRepoPlugins(repoFacts(repo()), ['acme-tools@acme', 'more@acme'], { run })
  assert.deepEqual(calls, ['plugin marketplace add acme/plugins', 'plugin install acme-tools@acme --scope user', 'plugin install more@acme --scope user'])
  assert.ok(lines.every((l) => l.includes('installed at user scope')))
})

