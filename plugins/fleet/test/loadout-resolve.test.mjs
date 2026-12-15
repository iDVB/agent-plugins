import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import { doctorConfig, main, showText } from '../scripts/loadout.mjs'
import { catalogLines, itemState, loadLayers, resolveLoadout, splitName } from '../scripts/loadout-resolve.mjs'

const write = (file, value) => {
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value))
}

/** A temp home + repo laid out like the plan's §2 examples (fake names and URLs only). */
export function fixture({ user, repo, tree, userFiles = {} } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'loadout-'))
  const home = join(root, 'home')
  const cwd = join(root, 'repo')
  mkdirSync(join(cwd, '.git'), { recursive: true })
  mkdirSync(home, { recursive: true })
  if (user !== null) write(join(home, '.config', 'fleet', 'config.json'), { loadouts: user ?? USER })
  for (const [name, def] of Object.entries(userFiles)) write(join(home, '.config', 'fleet', 'loadouts', `${name}.json`), def)
  if (repo !== null) write(join(cwd, 'fleet.config.json'), { branchPrefix: 'feat-', loadouts: repo ?? REPO })
  if (tree) write(join(cwd, '.fleet', 'loadout.json'), tree)
  write(join(cwd, '.mcp.json'), { mcpServers: { 'docs-server': { type: 'http', url: 'https://docs.example.com/mcp' } } })
  // env: {} keeps the default Claude account (#292) whatever CLAUDE_CONFIG_DIR the test runner has
  return { home, cwd, env: {} }
}

export const USER = {
  always: { add: { plugins: ['memory'], mcp: ['memory'], skills: ['whatnow'] }, env: { MEMORY_ACCOUNT: 'personal' } },
  catalog: {
    plugins: { memory: 'memory-plugin@example' },
    mcp: { memory: { match: { serverUrl: 'https://memory.example.com/*' } }, mail: { match: { serverUrl: 'https://mail.example.com/*' }, connector: true } },
  },
  never: {},
}
export const REPO = {
  use: 'dev',
  roles: { coordinator: 'coordinator', worker: 'dev' },
  catalog: { mcp: { 'cf-docs': { mcpJson: 'docs-server' } } },
  define: {
    dev: { describe: 'dev worker', add: { skills: ['platform', 'code-review=name-only', 'simplify=name-only'], mcp: ['cf-docs'], hooks: ['platform-line'] } },
    big: { extends: 'dev', add: { mcp: ['cf-observability'] } },
    coordinator: { extends: 'dev', add: { hooks: ['usage'] }, spawn: ['dev', 'big', 'security'] },
    finance: { describe: 'finance', add: { mcp: ['mail'] } },
  },
  never: { mcp: ['mail'] },
}
const resolveIn = (fx, session = {}) => resolveLoadout(loadLayers(fx), session)
const on = (r, kind) => r.items[kind].filter((i) => i.on).map((i) => i.name)

describe('loadout resolver', () => {
  it('the repo default resolves with the base, the user layer and the loadout', () => {
    const r = resolveIn(fixture())
    assert.deepEqual(r.errors, [])
    assert.equal(r.name, 'dev')
    assert.equal(r.chosenBy, 'repo')
    assert.deepEqual(on(r, 'plugins'), ['guard', 'fleet', 'memory'])
    assert.deepEqual(on(r, 'skills'), ['whatnow', 'platform', 'code-review', 'simplify'])
    assert.equal(itemState(r, 'skills', 'code-review').mode, 'name-only')
    assert.deepEqual(on(r, 'mcp'), ['memory', 'cf-docs'])
    assert.deepEqual(on(r, 'hooks'), ['role', 'trials', 'platform-line'])
    assert.equal(r.env.MEMORY_ACCOUNT.value, 'personal')
    assert.equal(itemState(r, 'tools', 'Read').on, true)
    assert.equal(itemState(r, 'tools', 'Workflow').on, false)
    assert.equal(r.browser.value, false)
  })

  it('a role picks its loadout; extends chains apply parent first', () => {
    const r = resolveIn(fixture(), { role: 'coordinator' })
    assert.equal(r.name, 'coordinator')
    assert.deepEqual(r.chain, ['dev', 'coordinator'])
    assert.ok(on(r, 'hooks').includes('usage'))
    assert.deepEqual(r.spawn, ['dev', 'big', 'security'])
  })

  it('a launch name that is a roles key resolves through roles (repo, then user, then base), above a tree use', () => {
    const repo = { ...REPO, roles: { coordinator: 'coordinator+finance' } }
    const fx = fixture({ repo, tree: { use: 'big' } })
    let r = resolveIn(fx, { loadout: 'coordinator' })
    assert.deepEqual(r.errors.filter((e) => !/mail/.test(e)), [])
    assert.equal(r.name, 'coordinator+finance')
    assert.equal(r.role, 'coordinator')
    assert.equal(r.chosenBy, 'repo roles')
    // the first part of a stack: the role's loadout plus the named add-ons
    r = resolveIn(fx, { loadout: 'coordinator+big' })
    assert.equal(r.name, 'coordinator+finance+big')
    // no repo roles: the user's, then the base's
    r = resolveIn(fixture({ repo: { ...REPO, roles: undefined }, user: { ...USER, roles: { coordinator: 'finance' } } }), { loadout: 'coordinator' })
    assert.equal(r.name, 'finance')
    assert.equal(r.chosenBy, 'user roles')
    r = resolveIn(fixture({ repo: { ...REPO, roles: undefined } }), { loadout: 'coordinator' })
    assert.equal(r.name, 'coordinator')
    assert.equal(r.chosenBy, 'base roles')
    // any roles key: worker → dev
    r = resolveIn(fixture(), { loadout: 'worker' })
    assert.equal(r.name, 'dev')
    assert.equal(r.role, 'worker')
    // literal (a definition checked by itself: doctor, codex sync) skips the roles
    r = resolveIn(fx, { loadout: 'coordinator', literal: true })
    assert.equal(r.name, 'coordinator')
    assert.equal(r.chosenBy, 'session')
    // a name that is not a role is unchanged
    assert.equal(resolveIn(fx, { loadout: 'finance' }).name, 'finance')
  })

  it('zones (#258): each loadout in the chain and each add-on adds its own; validated', () => {
    const repo = { ...REPO, define: { ...REPO.define, dev: { ...REPO.define.dev, zones: ['code'] }, big: { ...REPO.define.big, zones: ['logs', 'code'] }, mail: { zones: ['mail'] }, bad: { zones: 'mail' }, bad2: { zones: ['a b'] } } }
    const fx = fixture({ repo })
    assert.deepEqual(resolveIn(fx, { loadout: 'big' }).zones, ['code', 'logs'])
    assert.deepEqual(resolveIn(fx, { loadout: 'big+mail' }).zones, ['code', 'logs', 'mail'])
    assert.deepEqual(resolveIn(fixture(), { loadout: 'dev' }).zones, [])
    const errors = resolveIn(fx, { loadout: 'dev' }).errors
    assert.ok(errors.some((e) => /loadout bad .*\.zones: a list of zone names/.test(e)), errors.join('\n'))
    assert.ok(errors.some((e) => /loadout bad2 .*\.zones: a list of zone names/.test(e)))
    assert.match(showText(resolveIn(fx, { loadout: 'big+mail' })), /^zones: code, logs, mail$/m)
  })

  it('doctor warns about a zone no config defines (#258)', () => {
    const repo = { ...REPO, define: { ...REPO.define, mail: { zones: ['mail', 'ghost'] } } }
    const loaded = loadLayers(fixture({ repo }))
    assert.deepEqual([...loaded.zoneNames], [])
    loaded.zoneNames.add('mail')
    const { warnings } = doctorConfig(loaded)
    assert.ok(warnings.some((w) => /loadout mail: zone "ghost" is not defined/.test(w)), warnings.join('\n'))
    assert.ok(!warnings.some((w) => /zone "mail"/.test(w)))
  })

  it('loadLayers reads zone names from the top-level zones of the repo and user config (#258)', () => {
    const fx = fixture()
    write(join(fx.cwd, 'fleet.config.json'), { loadouts: REPO, zones: { mail: { paths: ['~/Mail'] } } })
    write(join(fx.home, '.config', 'fleet', 'config.json'), { loadouts: USER, zones: { finance: { paths: ['~/Money'] }, mail: {} } })
    assert.deepEqual([...loadLayers(fx).zoneNames].sort(), ['finance', 'mail'])
  })

  it('asks.from defaults to coordinator, takes the nearest def that sets it, and is validated', () => {
    assert.deepEqual(resolveIn(fixture(), { role: 'coordinator' }).asks, { from: ['coordinator'] })
    const repo = { ...REPO, define: { ...REPO.define, dev: { ...REPO.define.dev, asks: { from: ['*'] } }, bad: { asks: { from: 'x' } } } }
    assert.deepEqual(resolveIn(fixture({ repo }), { role: 'coordinator' }).asks, { from: ['*'] })
    const { errors } = doctorConfig(loadLayers(fixture({ repo })), { mcpJson: { mcpServers: {} } })
    assert.ok(errors.some((e) => /\.asks: \{ "from"/.test(e)))
    assert.ok(!errors.some((e) => /unknown key "asks"/.test(e)))
  })

  it('the nearest layer wins item by item: tree trims, session adds back', () => {
    const fx = fixture({ tree: { use: 'big', trim: { mcp: ['cf-docs'] } } })
    let r = resolveIn(fx)
    assert.equal(r.name, 'big')
    assert.equal(r.chosenBy, 'tree')
    assert.equal(itemState(r, 'mcp', 'cf-docs').on, false)
    assert.equal(itemState(r, 'mcp', 'cf-docs').by, 'tree')
    r = resolveIn(fx, { add: ['mcp:cf-docs'], trim: ['skills:whatnow'] })
    assert.equal(itemState(r, 'mcp', 'cf-docs').by, 'session')
    assert.equal(itemState(r, 'mcp', 'cf-docs').on, true)
    assert.equal(itemState(r, 'skills', 'whatnow').on, false)
  })

  it('a session loadout beats the tree; "+add-on" keeps the default and adds', () => {
    const fx = fixture({ tree: { use: 'big' } })
    assert.equal(resolveIn(fx, { loadout: 'dev' }).name, 'dev')
    const r = resolveIn(fx, { loadout: '+browser' })
    assert.equal(r.name, 'big+browser')
    assert.equal(r.browser.value, true)
    assert.equal(r.browser.by, 'loadout browser')
    const s = resolveIn(fixture(), { loadout: 'dev+security' })
    assert.ok(on(s, 'plugins').includes('security'))
    assert.equal(s.catalog.plugins.security, 'claude-security@claude-plugins-official')
  })

  it('"never" cannot be added back lower down', () => {
    const r = resolveIn(fixture(), { loadout: 'finance', add: ['mcp:mail'] })
    assert.equal(itemState(r, 'mcp', 'mail').on, false)
    assert.match(itemState(r, 'mcp', 'mail').by, /never \(repo\)/)
    assert.ok(r.warnings.some((w) => /mcp:mail is blocked by "never"/.test(w)))
  })

  it('the floor cannot be trimmed by anyone', () => {
    const r = resolveIn(fixture({ tree: { trim: { plugins: ['guard', 'fleet'] } } }), { trim: ['plugins:guard'] })
    assert.equal(itemState(r, 'plugins', 'guard').on, true)
    assert.equal(itemState(r, 'plugins', 'fleet').on, true)
    assert.ok(r.warnings.some((w) => /can't trim plugins:guard/.test(w)))
  })

  it('refuses secret-looking env names, launcher variables and unknown keys', () => {
    const r = resolveIn(fixture({ tree: { env: { API_TOKEN: 'x', FLEET_LOADOUT: 'y' }, bogus: 1 } }))
    assert.ok(r.errors.some((e) => /API_TOKEN.*secret/.test(e)))
    assert.ok(r.errors.some((e) => /FLEET_LOADOUT.*launcher/.test(e)))
    assert.ok(r.errors.some((e) => /unknown key "bogus"/.test(e)))
  })

  it('reports unknown loadouts and extends cycles', () => {
    const fx = fixture({ repo: { define: { a: { extends: 'b' }, b: { extends: 'a' } } } })
    assert.ok(resolveIn(fx, { loadout: 'a' }).errors.some((e) => /cycle: a → b → a/.test(e)))
    assert.ok(resolveIn(fx, { loadout: 'nope' }).errors.some((e) => /unknown loadout "nope"/.test(e)))
  })

  it('personal loadout files in ~/.config/fleet/loadouts define loadouts; the repo overrides by name', () => {
    const fx = fixture({ userFiles: { comms: { describe: 'mail', add: { mcp: ['mail'] } }, dev: { describe: 'user dev' } } })
    const loaded = loadLayers(fx)
    assert.equal(loaded.defs.get('comms').layer, 'user')
    assert.equal(loaded.defs.get('dev').layer, 'repo')
  })

  it('with no user or repo config the base alone resolves', () => {
    const r = resolveIn(fixture({ user: null, repo: null }))
    assert.deepEqual(r.errors, [])
    assert.equal(r.name, 'base')
    assert.deepEqual(on(r, 'plugins'), ['guard', 'fleet'])
  })

  // #292: the user layer per Claude account, keyed by config dir
  const WORK = {
    always: { add: { plugins: ['work-tools'], mcp: ['work-portal'] } },
    catalog: { mcp: { 'work-portal': { match: { serverUrl: 'https://portal.example.com/*' } } } },
    define: { inline: { describe: 'work inline' } },
    dir: 'work-loadouts',
    extraSettings: '~/.claude-work/fleet-extra.json',
  }
  const accounts = (fx, extra = {}) => ({ ...fx, ...extra })

  it('the default config dir keeps the top-level keys, even with accounts entries beside them (#292)', () => {
    const fx = fixture({ user: { ...USER, accounts: { '~/.claude-work': WORK } } })
    for (const env of [{}, { CLAUDE_CONFIG_DIR: join(fx.home, '.claude') }, { CLAUDE_CONFIG_DIR: `${join(fx.home, '.claude')}/` }]) {
      const r = resolveIn(accounts(fx, { env }))
      assert.deepEqual(r.errors, [])
      assert.equal(r.account.source, 'default')
      assert.ok(on(r, 'plugins').includes('memory'))
      assert.ok(!on(r, 'plugins').includes('work-tools'))
    }
  })

  it('a non-default config dir with an entry gets that layer, its loadouts dir and its extraSettings path (#292)', () => {
    const fx = fixture({ user: { ...USER, accounts: { '~/.claude-work': WORK } }, userFiles: { personal: { describe: 'personal only' } } })
    write(join(fx.home, '.config', 'fleet', 'work-loadouts', 'comms.json'), { describe: 'work comms', add: { mcp: ['work-chat'] } })
    const loaded = loadLayers(accounts(fx, { env: { CLAUDE_CONFIG_DIR: join(fx.home, '.claude-work') } }))
    assert.equal(loaded.account.source, 'account')
    assert.equal(loaded.account.key, '~/.claude-work')
    assert.equal(loaded.account.extraSettings, join(fx.home, '.claude-work', 'fleet-extra.json'))
    assert.equal(loaded.defs.get('comms').layer, 'user')
    assert.equal(loaded.defs.get('inline').layer, 'user')
    assert.ok(!loaded.defs.has('personal'), 'the default account\'s loadouts dir is not read')
    const r = resolveLoadout(loaded, {})
    assert.deepEqual(r.errors, [])
    assert.ok(on(r, 'plugins').includes('work-tools'))
    assert.ok(!on(r, 'plugins').includes('memory'))
    assert.ok(on(r, 'mcp').includes('work-portal'))
    assert.equal(r.env.MEMORY_ACCOUNT, undefined)
  })

  it('a non-default config dir with no entry gets no user layer; repo and tree still apply (#292)', () => {
    const fx = fixture({ user: { ...USER, accounts: { '~/.claude-work': WORK } }, tree: { add: { skills: ['tree-skill'] } } })
    const r = resolveIn(accounts(fx, { env: { CLAUDE_CONFIG_DIR: join(fx.home, '.claude-other') } }))
    assert.deepEqual(r.errors, [])
    assert.equal(r.account.source, 'none')
    assert.equal(r.files.user, undefined)
    assert.equal(r.name, 'dev')
    assert.deepEqual(on(r, 'plugins'), ['guard', 'fleet'])
    assert.ok(on(r, 'skills').includes('platform'))
    assert.ok(on(r, 'skills').includes('tree-skill'))
    assert.ok(!on(r, 'skills').includes('whatnow'))
  })

  it('launch (#313) is the launcher\'s key, not a layer key; a bad value is an error', () => {
    const ok = loadLayers(fixture({ user: { ...USER, launch: 'all', accounts: { '~/.claude-work': { launch: 'installed-here' } } } }))
    assert.ok(!ok.errors.some((e) => /launch/.test(e)), ok.errors.join('\n'))
    const bad = loadLayers(fixture({ user: { ...USER, launch: 'everywhere', accounts: { '~/.claude-work': { launch: 1 } } } }))
    assert.ok(bad.errors.some((e) => /loadouts\.launch: "installed-here" or "all"/.test(e)))
    assert.ok(bad.errors.some((e) => /loadouts\.accounts\["~\/\.claude-work"\]\.launch/.test(e)))
  })

  it('accounts entries are checked; one for the default dir is an error (#292)', () => {
    const fx = fixture({ user: { ...USER, accounts: { '~/.claude': { always: {} }, '~/.claude-x': { dir: 3, bogus: 1 } } } })
    assert.ok(resolveIn(fx).errors.some((e) => /accounts\["~\/.claude"\] is the default config dir/.test(e)))
    const r = resolveIn(accounts(fx, { env: { CLAUDE_CONFIG_DIR: join(fx.home, '.claude-x') } }))
    assert.ok(r.errors.some((e) => /accounts\["~\/.claude-x"\]\.dir: a path/.test(e)))
    assert.ok(r.errors.some((e) => /user: unknown key "bogus"/.test(e)))
  })

  it('show --why and doctor name the account layer (#292)', async () => {
    const fx = fixture({ user: { ...USER, accounts: { '~/.claude-work': WORK } } })
    const work = accounts(fx, { env: { CLAUDE_CONFIG_DIR: join(fx.home, '.claude-work') } })
    const out = []
    await main(['show', '--why'], { ...work, out: (s) => out.push(s), err: () => {} })
    assert.match(out[0], /user layer: loadouts\.accounts\["~\/\.claude-work"\]/)
    out.length = 0
    await main(['doctor'], { ...accounts(fx, { env: { CLAUDE_CONFIG_DIR: join(fx.home, '.claude-none') } }), out: (s) => out.push(s), err: () => {}, doctorInventory: () => ({ errors: [], warnings: [], notes: [] }), codexTrust: () => ({ ok: true, plugins: [], lines: [] }) })
    assert.match(out[0], /user layer: none: no loadouts\.accounts entry/)
    assert.match(out[0], /layers: base yes, user —/)
    out.length = 0
    await main(['show', '--why'], { ...fx, out: (s) => out.push(s), err: () => {} })
    assert.match(out[0], /user layer: default account/)
  })

  it('splitName', () => {
    assert.deepEqual(splitName('dev+browser+security'), { main: 'dev', addons: ['browser', 'security'] })
    assert.deepEqual(splitName('+browser'), { main: null, addons: ['browser'] })
  })
})

describe('loadout catalog and doctor', () => {
  it('the brief catalog is one line per loadout and fits 0.3k tokens', () => {
    const lines = catalogLines(loadLayers(fixture()))
    assert.ok(lines.some((l) => l.startsWith('browser: ')))
    assert.ok(lines.some((l) => l.startsWith('coordinator: ')))
    assert.ok(lines.join('\n').length <= 1200, 'about 4 chars per token')
  })

  it('doctor finds unknown names, catalog misses and missing .mcp.json entries', () => {
    const repo = {
      ...REPO,
      roles: { worker: 'ghost' },
      catalog: { mcp: { 'cf-docs': { mcpJson: 'missing' } } },
      define: { ...REPO.define, x: { add: { mcp: ['nowhere'] }, spawn: ['ghost'] } },
    }
    const { errors, warnings } = doctorConfig(loadLayers(fixture({ repo })), { mcpJson: { mcpServers: {} } })
    assert.ok(errors.some((e) => /roles.worker: unknown loadout "ghost"/.test(e)))
    assert.ok(warnings.some((w) => /"nowhere" is in no catalog/.test(w)))
    assert.ok(warnings.some((w) => /names "missing", which .mcp.json does not define/.test(w)))
    assert.ok(warnings.some((w) => /spawn names unknown loadout "ghost"/.test(w)))
  })

  it('the CLI shows a loadout with the layer that set each item', async () => {
    const fx = fixture()
    const out = []
    const code = await main(['show', 'dev+browser', '--why'], { ...fx, out: (s) => out.push(s) })
    assert.equal(code, 0)
    assert.match(out[0], /^loadout dev\+browser \(chosen by session/)
    assert.match(out[0], /mcp: memory \(user always\), cf-docs \(loadout dev\)/)
    assert.match(out[0], /browser: on \(loadout browser\)/)
  })

  it('showText lists errors', () => {
    assert.match(showText(resolveIn(fixture(), { loadout: 'nope' })), /error: unknown loadout "nope"/)
  })
})
