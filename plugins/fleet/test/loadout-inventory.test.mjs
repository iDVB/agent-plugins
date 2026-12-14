import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { INVENTORY_FILE, cachedInventory, claudeConfigDir, installedPlugins, installsKey, inventory, settingsEnabledPlugins } from '../scripts/loadout-inventory.mjs'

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
  writeFileSync(join(tree, INVENTORY_FILE), JSON.stringify({ version: '2.0.0', at: 'x', configDir: work, installs: '', tools: [], skills: [], plugins: [], mcp: [] }))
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

test("doctor's config-dir line reads ctx.env only, never the caller's CLAUDE_CONFIG_DIR (#285)", async () => {
  const { configDirLine } = await import('../scripts/loadout.mjs')
  const saved = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = '/caller/.claude-other'
  try {
    assert.equal(configDirLine({ home: '/h', env: {} }), 'claude config dir: /h/.claude (default)')
  } finally {
    if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = saved
  }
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

const INIT = (path) => `${JSON.stringify({ type: 'system', subtype: 'init', claude_code_version: '2.0.0', tools: ['Bash'], skills: [], plugins: [{ name: 'fleet', source: 'fleet@idvb', path }], mcp_servers: [] })}\n`

test('a plugin update re-probes: the cache is keyed on the install records too (#357)', () => {
  const home = mkdtempSync(join(tmpdir(), 'inv-'))
  const tree = join(home, 'tree')
  mkdirSync(join(tree, '.git'), { recursive: true })
  writeInstalled(join(home, '.claude'), '1.0.0')
  const probes = []
  const run = (cmd, args) => (args[0] === '--version' ? { status: 0, stdout: '2.0.0 (Claude Code)', stderr: '' } : (probes.push(1), { status: 0, stdout: INIT(`/cache/fleet/${probes.length}`), stderr: '' }))
  assert.equal(inventory({ cwd: tree, home, run, configDir: '' }).cached, false)
  assert.equal(inventory({ cwd: tree, home, run, configDir: '' }).cached, true)
  assert.equal(probes.length, 1)
  assert.equal(cachedInventory({ cwd: tree, home, configDir: '' }).stale, undefined)
  // the update moves the install folder: doctor sees a stale cache, the next launch probes again
  writeInstalled(join(home, '.claude'), '2.0.0')
  assert.match(cachedInventory({ cwd: tree, home, configDir: '' }).stale, /install records changed/)
  const inv = inventory({ cwd: tree, home, run, configDir: '' })
  assert.equal(inv.cached, false)
  assert.equal(probes.length, 2)
  assert.equal(inv.installs, installsKey([{ id: 'fleet@idvb', path: '/cache/fleet/2.0.0' }]))
  assert.equal(inv.installed[0].path, '/cache/fleet/2.0.0')
})

test('a cache from before #357 (no install key) is probed again once', () => {
  const home = mkdtempSync(join(tmpdir(), 'inv-'))
  const tree = join(home, 'tree')
  mkdirSync(join(tree, '.fleet', 'cache'), { recursive: true })
  mkdirSync(join(tree, '.git'), { recursive: true })
  writeFileSync(join(tree, INVENTORY_FILE), JSON.stringify({ version: '2.0.0', at: 'x', configDir: join(home, '.claude'), tools: [], skills: [], plugins: [], mcp: [] }))
  let probes = 0
  const run = (cmd, args) => (args[0] === '--version' ? { status: 0, stdout: '2.0.0', stderr: '' } : (probes++, { status: 0, stdout: INIT('/p'), stderr: '' }))
  assert.equal(inventory({ cwd: tree, home, run, configDir: '' }).cached, false)
  assert.equal(inventory({ cwd: tree, home, run, configDir: '' }).cached, true)
  assert.equal(probes, 1)
})

test('a failed probe is tried once more, then throws loudly (#357)', () => {
  const home = mkdtempSync(join(tmpdir(), 'inv-'))
  const tree = join(home, 'tree')
  mkdirSync(join(tree, '.git'), { recursive: true })
  let probes = 0
  const flaky = (cmd, args) => (args[0] === '--version' ? { status: 0, stdout: '2.0.0', stderr: '' } : ++probes === 1 ? { status: 1, stdout: '', stderr: 'settling' } : { status: 0, stdout: INIT('/p'), stderr: '' })
  assert.equal(inventory({ cwd: tree, home, run: flaky, configDir: '' }).cached, false)
  assert.equal(probes, 2)
  probes = 0
  const broken = (cmd, args) => (args[0] === '--version' ? { status: 0, stdout: '2.0.1', stderr: '' } : (probes++, { status: 7, stdout: '', stderr: 'boom' }))
  assert.throws(() => inventory({ cwd: tree, home, run: broken, configDir: '', refresh: true }), /inventory probe failed twice \(exit 7\): boom/)
  assert.equal(probes, 2)
})
