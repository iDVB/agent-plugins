import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { INVENTORY_FILE, cachedInventory, claudeConfigDir, installedPlugins, inventory, settingsEnabledPlugins } from '../scripts/loadout-inventory.mjs'

function writeInstalled(dir, version) {
  mkdirSync(join(dir, 'plugins'), { recursive: true })
  const plugins = { 'fleet@idvb': [{ scope: 'user', installPath: `/cache/fleet/${version}` }] }
  writeFileSync(join(dir, 'plugins', 'installed_plugins.json'), JSON.stringify({ plugins }))
}

test('installedPlugins reads ~/.claude when no config dir is set (#285)', () => {
  const home = mkdtempSync(join(tmpdir(), 'inv-'))
  writeInstalled(join(home, '.claude'), 'personal')
  assert.deepEqual(installedPlugins({ home, cwd: home, configDir: '' }), [{ id: 'fleet@idvb', name: 'fleet', path: '/cache/fleet/personal', here: true }])
})

test('installedPlugins marks an install for another folder only as not here (#313)', () => {
  const home = mkdtempSync(join(tmpdir(), 'inv-'))
  const tree = join(home, 'tree')
  mkdirSync(join(home, '.claude', 'plugins'), { recursive: true })
  const plugins = { 'x@m': [{ scope: 'local', projectPath: join(home, 'other'), installPath: '/cache/x' }] }
  writeFileSync(join(home, '.claude', 'plugins', 'installed_plugins.json'), JSON.stringify({ plugins }))
  assert.equal(installedPlugins({ home, cwd: tree, configDir: '' })[0].here, false)
})

test('installedPlugins follows CLAUDE_CONFIG_DIR for another account (#285)', () => {
  const home = mkdtempSync(join(tmpdir(), 'inv-'))
  writeInstalled(join(home, '.claude'), 'personal')
  writeInstalled(join(home, '.claude-work'), 'work')
  assert.equal(installedPlugins({ home, cwd: home, configDir: join(home, '.claude-work') })[0].path, '/cache/fleet/work')
})

test('the inventory cache is per config dir: another account re-probes, doctor sees no cache (#285)', () => {
  const home = mkdtempSync(join(tmpdir(), 'inv-'))
  const tree = join(home, 'tree')
  const work = join(home, '.claude-work')
  mkdirSync(join(tree, '.fleet', 'cache'), { recursive: true })
  writeFileSync(join(tree, INVENTORY_FILE), JSON.stringify({ version: '2.0.0', at: 'x', configDir: work, tools: [], skills: [], plugins: [], mcp: [] }))
  const calls = []
  const run = (cmd, args) => (calls.push(args[0]), args[0] === '--version' ? { status: 0, stdout: '2.0.0 (Claude Code)', stderr: '' } : { status: 1, stdout: '', stderr: 'probe ran' })
  assert.equal(inventory({ cwd: tree, home, run, configDir: work }).cached, true)
  assert.deepEqual(calls, ['--version'])
  assert.throws(() => inventory({ cwd: tree, home, run, configDir: '' }), /probe failed.*probe ran/)
  assert.equal(cachedInventory({ cwd: tree, home, configDir: work }).version, '2.0.0')
  assert.equal(cachedInventory({ cwd: tree, home, configDir: '' }), null)
  assert.equal(claudeConfigDir({ home, configDir: '' }), join(home, '.claude'))
})

test('doctor names the config dir in use (#285)', async () => {
  const { configDirLine } = await import('../scripts/loadout.mjs')
  assert.equal(configDirLine({ home: '/h', env: {} }), 'claude config dir: /h/.claude (default)')
  assert.equal(configDirLine({ home: '/h', env: { CLAUDE_CONFIG_DIR: '/h/.claude-work' } }), 'claude config dir: /h/.claude-work (CLAUDE_CONFIG_DIR)')
})

test('settingsEnabledPlugins: user, then project, then local settings win; read only (#313)', () => {
  const home = mkdtempSync(join(tmpdir(), 'inv-'))
  const cfg = join(home, '.claude-two')
  const tree = join(home, 'tree')
  mkdirSync(join(tree, '.git'), { recursive: true })
  mkdirSync(join(tree, '.claude'), { recursive: true })
  mkdirSync(cfg, { recursive: true })
  writeFileSync(join(cfg, 'settings.json'), JSON.stringify({ enabledPlugins: { 'a@m': true, 'b@m': true, 'c@m': false } }))
  writeFileSync(join(tree, '.claude', 'settings.json'), JSON.stringify({ enabledPlugins: { 'b@m': false, 'd@m': true, 'e@m': 'yes' } }))
  writeFileSync(join(tree, '.claude', 'settings.local.json'), JSON.stringify({ enabledPlugins: { 'c@m': true } }))
  const sub = join(tree, 'pkg')
  mkdirSync(sub)
  assert.deepEqual(settingsEnabledPlugins({ home, cwd: sub, configDir: cfg }), { 'a@m': true, 'b@m': false, 'c@m': true, 'd@m': true })
  // the default config dir has no settings: only the tree's files count
  assert.deepEqual(settingsEnabledPlugins({ home, cwd: tree, configDir: '' }), { 'b@m': false, 'd@m': true, 'c@m': true })
  // a broken file counts as empty
  writeFileSync(join(tree, '.claude', 'settings.local.json'), '{not json')
  assert.equal(settingsEnabledPlugins({ home, cwd: tree, configDir: cfg })['c@m'], false)
})

test('the cached inventory carries enabledHere, read fresh from the settings (#313)', () => {
  const home = mkdtempSync(join(tmpdir(), 'inv-'))
  const tree = join(home, 'tree')
  mkdirSync(join(tree, '.git'), { recursive: true })
  mkdirSync(join(tree, '.fleet', 'cache'), { recursive: true })
  mkdirSync(join(tree, '.claude'), { recursive: true })
  writeFileSync(join(tree, INVENTORY_FILE), JSON.stringify({ version: '1', configDir: join(home, '.claude'), tools: [], skills: [], plugins: [], mcp: [] }))
  writeFileSync(join(tree, '.claude', 'settings.local.json'), JSON.stringify({ enabledPlugins: { 'fleet@m': true } }))
  assert.deepEqual(cachedInventory({ home, cwd: tree, configDir: '' }).enabledHere, { 'fleet@m': true })
})
