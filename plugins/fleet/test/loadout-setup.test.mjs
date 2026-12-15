import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, it } from 'node:test'

import { checkoutFleet, findFleet, installSkewLine, installedFleet, launcherLine, main as launch, repoConfig } from '../bin/fleet-claude.mjs'
import {
  BEGIN,
  END,
  LAUNCHER_SRC,
  addBlock,
  block,
  launcherPath,
  removeBlock,
} from '../scripts/loadout-setup.mjs'
import { main } from '../scripts/loadout.mjs'

/** A temp folder with no repo config (the launcher is off there). */
const bare = () => mkdtempSync(join(tmpdir(), 'fleet-setup-'))
/** A temp folder whose fleet.config.json turns the launcher on for everything under it. */
const tmp = () => {
  const d = bare()
  writeFileSync(join(d, 'fleet.config.json'), '{}')
  return d
}
const fakeFleet = (root, version) => {
  mkdirSync(join(root, 'scripts'), { recursive: true })
  mkdirSync(join(root, '.claude-plugin'), { recursive: true })
  writeFileSync(join(root, 'scripts', 'loadout.mjs'), '')
  writeFileSync(join(root, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'fleet', ...(version && { version }) }))
  return root
}
const registry = (home, plugins) => {
  mkdirSync(join(home, '.claude', 'plugins'), { recursive: true })
  writeFileSync(
    join(home, '.claude', 'plugins', 'installed_plugins.json'),
    JSON.stringify({ version: 2, plugins }),
  )
}

describe('launcher lookup', () => {
  it('picks the newest installed fleet@<any marketplace> whose path still exists', () => {
    const home = tmp()
    const a = fakeFleet(join(home, 'cache', 'm1', 'fleet', '0.9.0'))
    const b = fakeFleet(join(home, 'cache', 'm2', 'fleet', '0.15.1'))
    registry(home, {
      'fleet@m1': [{ installPath: a, version: '0.9.0' }],
      'fleet@m2': [
        { installPath: b, version: '0.15.1' },
        { installPath: join(home, 'gone'), version: '9.0.0' },
      ],
      'guard@m2': [{ installPath: fakeFleet(join(home, 'g')), version: '99.0.0' }],
    })
    assert.equal(installedFleet({}, home), b)
    assert.deepEqual(
      { ...findFleet({ cwd: home, env: {}, home }), entry: undefined },
      { root: b, from: 'installed', version: '0.15.1', entry: undefined, config: join(home, 'fleet.config.json') },
    )
  })

  it('honours CLAUDE_CONFIG_DIR and returns null without a registry', () => {
    const home = tmp()
    assert.equal(installedFleet({}, home), null)
    const cfg = join(home, 'cfg')
    const p = fakeFleet(join(home, 'p'))
    mkdirSync(join(cfg, 'plugins'), { recursive: true })
    writeFileSync(
      join(cfg, 'plugins', 'installed_plugins.json'),
      JSON.stringify({ plugins: { 'fleet@x': [{ installPath: p, version: '1.0.0' }] } }),
    )
    assert.equal(installedFleet({ CLAUDE_CONFIG_DIR: cfg }, home), p)
  })

  it('doctor says which fleet the launcher uses here, and that a repo without fleet.config.json is off', async () => {
    const home = bare()
    const tree = join(home, 'tree')
    mkdirSync(join(tree, '.git'), { recursive: true })
    const inst = fakeFleet(join(home, 'inst'))
    registry(home, { 'fleet@m': [{ installPath: inst, version: '1.0.0', scope: 'user' }] })
    const doctor = async () => {
      const out = []
      await main(['doctor'], { cwd: tree, home, env: {}, out: (s) => out.push(s), err: () => {}, doctorInventory: () => ({ errors: [], warnings: [], notes: [] }) })
      return out.join('\n')
    }
    assert.match(await doctor(), /^launcher here: plain claude \(no fleet\.config\.json in this repo/m)
    writeFileSync(join(tree, 'fleet.config.json'), '{}')
    assert.match(await doctor(), /^launcher here: .*inst \(user-scope install 1\.0\.0\) · on: .*tree\/fleet\.config\.json$/m)
  })

  it('the on-switch is the repo config, up to the git root; then a user-scope install serves every such repo', () => {
    const home = bare()
    const user = fakeFleet(join(home, 'cache', 'm', 'fleet', '0.27.0'), '0.27.0')
    const local = fakeFleet(join(home, 'cache', 'm', 'fleet', '0.20.0'), '0.20.0')
    const tree = join(home, 'tree')
    const other = join(home, 'other')
    mkdirSync(join(tree, '.git'), { recursive: true })
    mkdirSync(join(tree, 'a', 'b'), { recursive: true })
    mkdirSync(join(other, '.git'), { recursive: true })
    registry(home, {
      'fleet@m': [
        { installPath: user, version: '0.27.0', scope: 'user' },
        { installPath: local, version: '0.20.0', scope: 'local', projectPath: tree },
      ],
    })
    // no fleet.config.json in either repo: off, even with installs
    assert.equal(findFleet({ cwd: other, env: {}, home }), null)
    assert.equal(findFleet({ cwd: tree, env: {}, home }), null)
    // a config above the git root does not count
    writeFileSync(join(home, 'fleet.config.json'), '{}')
    assert.equal(repoConfig(other), null)
    writeFileSync(join(other, 'fleet.config.json'), '{}')
    writeFileSync(join(tree, 'fleet.config.json'), '{}')
    assert.equal(repoConfig(join(tree, 'a', 'b')), join(tree, 'fleet.config.json'))
    // user scope serves a repo with no install of its own; the newer copy wins over this folder's record
    assert.equal(findFleet({ cwd: other, env: {}, home }).root, user)
    assert.equal(findFleet({ cwd: join(tree, 'a', 'b'), env: {}, home }).root, user)
    registry(home, {
      'fleet@m': [
        { installPath: user, version: '0.27.0', scope: 'user' },
        { installPath: fakeFleet(join(home, 'cache', 'm', 'fleet', '0.29.0'), '0.29.0'), version: '0.29.0', scope: 'local', projectPath: tree },
      ],
    })
    assert.match(launcherLine({ cwd: tree, env: {}, home }), /\(local install for .*tree 0\.29\.0\) · on: /)
    assert.equal(installedFleet({}, home, other), user)
  })

  it('doctor and setup status flag user-scope and local records at different versions (#307)', async () => {
    const home = tmp()
    const tree = join(home, 'tree')
    const other = join(home, 'other')
    mkdirSync(tree, { recursive: true })
    mkdirSync(other, { recursive: true })
    const user = fakeFleet(join(home, 'cache', 'm', 'fleet', '0.25.0'), '0.25.0')
    const local = fakeFleet(join(home, 'cache', 'm', 'fleet', '0.29.0'), '0.29.0')
    registry(home, {
      'fleet@m': [
        { installPath: user, version: '0.25.0', scope: 'user' },
        { installPath: local, version: '0.29.0', scope: 'local', projectPath: tree },
      ],
    })
    const want = `warning: fleet installs differ: user-scope install 0.25.0 is behind the local install for ${tree} 0.29.0; claude plugin update fleet@m --scope user`
    assert.equal(installSkewLine({ cwd: tree, env: {}, home }), want)
    // a folder without its own record still hears about the account's records
    assert.equal(installSkewLine({ cwd: other, env: {}, home }), want)
    const out = []
    await main(['doctor'], { cwd: tree, home, env: {}, out: (s) => out.push(s), err: () => {}, doctorInventory: () => ({ errors: [], warnings: [], notes: [] }) })
    assert.ok(out.join('\n').split('\n').includes(want))
    const st = []
    await main(['setup', 'status', '--shell', 'zsh', '--rc', join(home, 'rc')], { cwd: tree, home, env: { XDG_DATA_HOME: join(home, 'data') }, out: (s) => st.push(s), err: () => {} })
    assert.match(st.join('\n'), /^launcher here: .*\(local install for .*tree 0\.29\.0\)/m)
    assert.ok(st.join('\n').split('\n').includes(want))
    registry(home, { 'fleet@m': [{ installPath: user, version: '0.29.0', scope: 'user' }, { installPath: local, version: '0.29.0', scope: 'local', projectPath: tree }] })
    assert.equal(installSkewLine({ cwd: tree, env: {}, home }), null)
  })

  it("never uses another folder's project or local install", () => {
    const home = tmp()
    const other = fakeFleet(join(home, 'cache', 'm', 'fleet', '0.25.0'))
    const mine = fakeFleet(join(home, 'cache', 'm', 'fleet', '0.20.0'))
    const treeA = join(home, 'repo-a')
    const treeB = join(home, 'repo-b')
    mkdirSync(join(treeA, 'sub'), { recursive: true })
    mkdirSync(treeB, { recursive: true })
    registry(home, {
      'fleet@m': [{ installPath: other, version: '0.25.0', scope: 'local', projectPath: treeA }],
    })
    assert.equal(installedFleet({}, home, treeB), null)
    assert.equal(findFleet({ cwd: treeB, env: {}, home }), null)
    assert.equal(installedFleet({}, home, join(treeA, 'sub')), other)
    assert.equal(installedFleet({}, home, treeA + '-x'), null)
    registry(home, {
      'fleet@m': [
        { installPath: other, version: '0.25.0', scope: 'local', projectPath: treeA },
        { installPath: mine, version: '0.20.0', scope: 'user' },
      ],
    })
    assert.equal(installedFleet({}, home, treeB), mine)
    assert.equal(installedFleet({}, home, treeA), other)
  })

  it('prefers the checkout when run inside one', () => {
    const home = tmp()
    registry(home, {
      'fleet@m': [{ installPath: fakeFleet(join(home, 'inst')), version: '1.0.0' }],
    })
    const repo = join(home, 'repo')
    const co = fakeFleet(join(repo, 'plugins', 'fleet'), '1.0.0')
    mkdirSync(join(repo, 'a', 'b'), { recursive: true })
    assert.equal(checkoutFleet(join(repo, 'a', 'b')), co)
    const f = findFleet({ cwd: join(repo, 'a', 'b'), env: {}, home })
    assert.equal(f.root, co)
    assert.equal(f.from, 'checkout')
  })

  it('a checkout and an install here: the newer version wins, a tie goes to the checkout (#317)', () => {
    const home = tmp()
    const repo = join(home, 'repo')
    const co = fakeFleet(join(repo, 'plugins', 'fleet'), '0.27.0')
    const inst = fakeFleet(join(home, 'cache', 'm', 'fleet', '0.29.0'), '0.29.0')
    const plugins = (version) => ({ 'fleet@m': [{ installPath: inst, version, scope: 'local', projectPath: repo }] })
    registry(home, plugins('0.29.0'))
    let f = findFleet({ cwd: repo, env: {}, home })
    assert.equal(f.root, inst)
    assert.equal(f.other.root, co)
    assert.match(
      launcherLine({ cwd: repo, env: {}, home }),
      /^launcher here: .*0\.29\.0 \(local install for .*repo 0\.29\.0; newer than the checkout 0\.27\.0 at .*plugins\/fleet\) · on: /,
    )
    // the copy's own plugin.json wins over a stale registry version
    registry(home, plugins('0.1.0'))
    assert.equal(findFleet({ cwd: repo, env: {}, home }).root, inst)
    // a newer checkout wins; so does a tie
    writeFileSync(join(co, '.claude-plugin', 'plugin.json'), '{"name":"fleet","version":"0.30.0"}')
    f = findFleet({ cwd: repo, env: {}, home })
    assert.equal(f.root, co)
    assert.match(launcherLine({ cwd: repo, env: {}, home }), /\(checkout 0\.30\.0; newer than the local install for .*repo 0\.29\.0 at /)
    writeFileSync(join(co, '.claude-plugin', 'plugin.json'), '{"name":"fleet","version":"0.29.0"}')
    assert.equal(findFleet({ cwd: repo, env: {}, home }).root, co)
    assert.match(launcherLine({ cwd: repo, env: {}, home }), /same version as the local install/)
  })

  it("a user-scope install is compared with the checkout; another folder's install never (#317)", () => {
    const home = tmp()
    const repo = join(home, 'repo')
    const co = fakeFleet(join(repo, 'plugins', 'fleet'), '0.27.0')
    const user = fakeFleet(join(home, 'cache', 'm', 'fleet', 'u'), '0.29.0')
    const elsewhere = fakeFleet(join(home, 'cache', 'm', 'fleet', 'e'), '0.31.0')
    registry(home, {
      'fleet@m': [
        { installPath: user, version: '0.29.0', scope: 'user' },
        { installPath: elsewhere, version: '0.31.0', scope: 'local', projectPath: join(home, 'other') },
      ],
    })
    assert.equal(findFleet({ cwd: repo, env: {}, home }).root, user)
    assert.equal(findFleet({ cwd: repo, env: {}, home }).other.root, co)
  })

  const run = async (args, ctx) => {
    const calls = []
    const errs = []
    const status = await launch(args, {
      env: {},
      err: (s) => errs.push(s),
      spawn: (cmd, a) => (calls.push([cmd, ...a]), 7),
      ...ctx,
    })
    return { status, calls, errs }
  }

  it('a repo without fleet.config.json → plain claude, no line, launch flags stripped with one line', async () => {
    const home = bare()
    registry(home, { 'fleet@m': [{ installPath: fakeFleet(join(home, 'inst')), version: '1.0.0' }] })
    const load = async () => assert.fail('should not load')
    let r = await run(['-c'], { cwd: home, home, load })
    assert.deepEqual(r.calls, [['claude', '-c']])
    assert.deepEqual(r.errs, [])
    r = await run(['-l', 'base', '-c'], { cwd: home, home, load })
    assert.deepEqual(r.calls, [['claude', '-c']])
    assert.match(r.errs.join('\n'), /--loadout base ignored: the launcher is off/)
  })

  it('missing fleet → plain claude with one warning line', async () => {
    const home = tmp()
    const r = await run(['-c'], { cwd: home, home })
    assert.deepEqual(r.calls, [['claude', '-c']])
    assert.equal(r.status, 7)
    assert.equal(r.errs.length, 1)
    assert.match(r.errs[0], /fleet not found.*plain claude/)
  })

  it('loads fleet and runs loadout exec -- claude', async () => {
    const home = tmp()
    registry(home, {
      'fleet@m': [{ installPath: fakeFleet(join(home, 'inst')), version: '1.0.0' }],
    })
    const load = async () => ({
      main: async (argv, ctx) => ctx.spawn(argv[2], ['--settings', '{}', ...argv.slice(3)], {}),
    })
    const r = await run(['-c'], { cwd: home, home, load })
    assert.deepEqual(r.calls, [['claude', '--settings', '{}', '-c']])
    assert.deepEqual(r.errs, [])
  })

  it('a loadout error before launch, or a load failure → plain claude', async () => {
    const home = tmp()
    registry(home, {
      'fleet@m': [{ installPath: fakeFleet(join(home, 'inst')), version: '1.0.0' }],
    })
    const failing = async () => ({
      main: async (_a, ctx) => (ctx.err('loadout: error: bad config'), 1),
    })
    let r = await run(['x'], { cwd: home, home, load: failing })
    assert.deepEqual(r.calls, [['claude', 'x']])
    assert.equal(r.errs[0], 'loadout: error: bad config')
    assert.match(
      r.errs.at(-1),
      /^fleet-claude: loadout failed before launch \(exit 1\) with the fleet user-scope install 1\.0\.0 at .*inst; fix the error above, or update that install \(claude plugin update fleet@m --scope user\); starting plain claude$/,
    )
    r = await run(['x'], {
      cwd: home,
      home,
      load: async () => {
        throw new Error('boom')
      },
    })
    assert.deepEqual(r.calls, [['claude', 'x']])
    assert.match(r.errs[0], /can't load fleet's loadout from the user-scope install .* \(boom\); update that install/)
  })

  it('an unknown key from a newer config: says this fleet copy is older, and how to update it (#317)', async () => {
    const home = tmp()
    const repo = join(home, 'repo')
    fakeFleet(join(repo, 'plugins', 'fleet'), '0.27.0')
    const failing = async () => ({
      main: async (_a, ctx) => (ctx.err('loadout: error: user: unknown key "accounts"'), 1),
    })
    const r = await run(['x'], { cwd: repo, home, load: failing })
    assert.deepEqual(r.calls, [['claude', 'x']])
    assert.equal(r.errs[0], 'loadout: error: user: unknown key "accounts"')
    assert.match(
      r.errs.at(-1),
      /^fleet-claude: this fleet copy \(checkout 0\.27\.0 at .*repo\/plugins\/fleet\) is older than your config \(or a key is misspelled\); update that checkout \(git pull in .*repo\); starting plain claude$/,
    )
  })

  it('subcommands and FLEET_LAUNCHER=off pass straight through', async () => {
    const home = tmp()
    const load = async () => assert.fail('should not load')
    assert.deepEqual((await run(['mcp', 'list'], { cwd: home, home, load })).calls, [
      ['claude', 'mcp', 'list'],
    ])
    assert.deepEqual(
      (await run(['-c'], { cwd: home, home, load, env: { FLEET_LAUNCHER: 'off' } })).calls,
      [['claude', '-c']],
    )
  })
})

const OLD = [
  'export PATH=/x',
  '# Starts hand-started Claude sessions on the resolved loadout. Add it to your shell rc yourself;',
  '# `command claude` skips it for one session.',
  'claude() { /opt/src/fleet-repo/plugins/fleet/bin/loadout exec -- claude "$@"; }',
  'alias ll="ls -l"',
  '',
].join('\n')

describe('rc edit', () => {
  const blk = block('zsh', '$HOME/.local/share/fleet/fleet-claude.mjs')

  it('adds the block once (idempotent)', () => {
    const a = addBlock('export PATH=/x\n', blk)
    assert.equal(a.found, null)
    assert.equal(a.text, `export PATH=/x\n\n${blk}\n`)
    const b = addBlock(a.text, blk)
    assert.equal(b.changed, false)
    assert.equal(addBlock('', blk).text, `${blk}\n`)
  })

  it('replaces an older hard-coded fleet line and its comment in place', () => {
    const r = addBlock(OLD, blk)
    assert.equal(r.found, 'old')
    assert.equal(r.text, ['export PATH=/x', blk, 'alias ll="ls -l"', ''].join('\n'))
    assert.equal(addBlock(r.text, blk).changed, false)
  })

  it('updates a block that differs (e.g. another shell or path)', () => {
    const r = addBlock(`a\n${block('zsh', '/old/path.mjs')}\nb\n`, blk)
    assert.equal(r.found, 'block')
    assert.equal(r.text, `a\n${blk}\nb\n`)
  })

  it('removes the block and old lines; nothing to remove is a no-op', () => {
    const added = addBlock('export PATH=/x\n', blk).text
    assert.equal(removeBlock(added).text, 'export PATH=/x\n')
    assert.ok(!removeBlock(OLD).text.includes('claude()'))
    assert.equal(removeBlock('x\n').changed, false)
  })

  it('fish gets a fish function', () => {
    const f = block('fish', '/p/fleet-claude.mjs')
    assert.match(f, /^ {2}function claude; .*command claude \$argv; end; end$/m)
    assert.ok(f.startsWith(BEGIN) && f.endsWith(END))
  })
})

describe('loadout setup (temp rc only)', () => {
  const st = (present, user) => ({ present, ref: null, user })
  const ALL = { fleet: '1.0.0', guard: '1.0.0', extras: '1.0.0' }
  /** The plugin step is faked: `needs` is what the account lacks; `setupCalls` records fleet-update runs. */
  const cli = async (args, home, { needs = { market: 'mk', claude: { state: st(true, ALL), missing: [] }, codex: null }, setupCalls = [] } = {}) => {
    const out = []
    const status = await main(['setup', ...args], {
      home,
      env: { SHELL: '/bin/zsh' },
      out: (s) => out.push(s),
      err: (s) => out.push(s),
      pluginNeeds: () => needs,
      pluginSetup: (a) => {
        setupCalls.push(a)
        return 0
      },
    })
    return { status, out: out.join('\n') }
  }

  it('shell prints the portable line, with no checkout path in it', async () => {
    const home = tmp()
    const r = await cli(['shell'], home)
    assert.equal(r.status, 0)
    assert.match(r.out, /node "\$HOME\/\.local\/share\/fleet\/fleet-claude\.mjs" "\$@"/)
    assert.doesNotMatch(r.out, /plugins\/fleet\/bin\/loadout/)
  })

  it('write adds a missing marketplace and user-scope installs once, through fleet-update --keep', async () => {
    const home = tmp()
    const rc = join(home, 'rc')
    const needs = { market: 'mk', claude: { state: st(false, {}), missing: ['marketplace', 'fleet', 'guard', 'extras'] }, codex: { state: st(true, ALL), missing: [] } }
    const setupCalls = []
    let r = await cli(['write', '--rc', rc], home, { needs, setupCalls })
    assert.match(r.out, /add the missing plugins at user scope: fleet-update --keep --claude-only/)
    assert.equal(setupCalls.length, 0)
    r = await cli(['write', '--rc', rc, '--yes'], home, { needs, setupCalls })
    assert.equal(r.status, 0)
    assert.deepEqual(setupCalls, [['--keep', '--claude-only']])
    assert.match((await cli(['status', '--rc', rc], home, { needs })).out, /plugins: claude: fleet -, guard -, extras - \(marketplace mk not added\); missing marketplace, fleet, guard, extras · codex: fleet 1\.0\.0.*setup write --yes adds them/)
    // with nothing missing and the rc set up, write is a no-op
    assert.match((await cli(['write', '--rc', rc, '--yes'], home, { setupCalls })).out, /already set up/)
    assert.equal(setupCalls.length, 1)
  })

  it('write needs --yes, copies the launcher, is idempotent; off removes both', async () => {
    const home = tmp()
    const rc = join(home, 'rc')
    writeFileSync(rc, OLD)
    const lp = launcherPath({}, home)
    let r = await cli(['write', '--rc', rc], home)
    assert.match(r.out, /would copy the launcher.*replace the old fleet line/)
    assert.equal(readFileSync(rc, 'utf8'), OLD)
    assert.equal(existsSync(lp.abs), false)
    r = await cli(['write', '--rc', rc, '--yes'], home)
    assert.equal(r.status, 0)
    assert.equal(readFileSync(lp.abs, 'utf8'), readFileSync(LAUNCHER_SRC, 'utf8'))
    assert.ok(readFileSync(rc, 'utf8').includes(BEGIN))
    assert.match((await cli(['write', '--rc', rc, '--yes'], home)).out, /already set up/)
    assert.match((await cli(['status', '--rc', rc], home)).out, /rc: set up\n.*\(current\)/)
    r = await cli(['off', '--rc', rc, '--yes'], home)
    assert.equal(r.status, 0)
    assert.equal(readFileSync(rc, 'utf8'), 'export PATH=/x\nalias ll="ls -l"\n')
    assert.equal(existsSync(lp.abs), false)
    assert.match((await cli(['off', '--rc', rc], home)).out, /nothing to remove/)
  })
})

describe('launcher --emit (#285)', () => {
  const load = (extraEnv) => async () => ({
    main: async (argv, ctx) =>
      ctx.spawn('claude', ['--settings', `{"x":"it's"}`, ...argv.slice(3)], { HOME: '/h', ...extraEnv }),
  })
  const emitRun = async (argv, ctx) => {
    const out = []
    const errs = []
    const status = await launch(argv, { write: (s) => out.push(s), err: (s) => errs.push(s), spawn: () => assert.fail('no spawn'), ...ctx })
    return { status, out: out.join(''), errs }
  }

  it('sh: exports only the env the loadout changed, then set -- the full args', async () => {
    const home = tmp()
    registry(home, { 'fleet@m': [{ installPath: fakeFleet(join(home, 'inst')), version: '1.0.0' }] })
    const r = await emitRun(['--emit=sh', '--', '-c', 'a b'], { cwd: home, home, env: { HOME: '/h' }, load: load({ FLEET_LOADOUT: 'base' }) })
    assert.equal(r.status, 0)
    assert.equal(r.out, `export FLEET_LOADOUT='base'\nset -- '--settings' '{"x":"it'\\''s"}' '-c' 'a b'\n`)
  })

  it('fish: NUL tokens — env count, K=V pairs, args', async () => {
    const home = tmp()
    registry(home, { 'fleet@m': [{ installPath: fakeFleet(join(home, 'inst')), version: '1.0.0' }] })
    const r = await emitRun(['--emit=fish', '--', '-c'], { cwd: home, home, env: { HOME: '/h' }, load: load({ A: '1=2' }) })
    assert.deepEqual(r.out.split('\0'), ['1', 'A=1=2', '--settings', `{"x":"it's"}`, '-c', ''])
  })

  it('every fallback prints nothing and exits 0, so the kept function runs with the original args', async () => {
    const home = tmp()
    let r = await emitRun(['--emit=sh', '--', '-c'], { cwd: home, home, env: {} })
    assert.deepEqual([r.status, r.out], [0, ''])
    assert.match(r.errs[0], /fleet not found.*; starting your claude function without the loadout/)
    registry(home, { 'fleet@m': [{ installPath: fakeFleet(join(home, 'inst')), version: '1.0.0' }] })
    r = await emitRun(['--emit=sh', '--', 'x'], { cwd: home, home, env: {}, load: async () => ({ main: async (_a, ctx) => (ctx.err('loadout: error: bad'), 1) }) })
    assert.deepEqual([r.status, r.out], [0, ''])
    assert.equal(r.errs.length, 2)
    assert.equal(r.errs[0], 'loadout: error: bad')
    assert.match(r.errs[1], /^fleet-claude: loadout failed before launch \(exit 1\) with the fleet .*; starting your claude function without the loadout$/)
    r = await emitRun(['--emit=sh', '--', 'mcp', 'list'], { cwd: home, home, env: {} })
    assert.deepEqual([r.status, r.out, r.errs], [0, '', []])
  })
})

// Real zsh / bash (fish when installed) with a temp HOME, a fake `claude` binary and a fake account shim.
describe('rc block in a real shell (#285)', () => {
  const which = (s) => spawnSync('/bin/sh', ['-c', `command -v ${s}`], { encoding: 'utf8' }).stdout.trim()
  const scene = ({ failLoadout = false } = {}) => {
    const home = tmp()
    const bin = join(home, 'bin')
    mkdirSync(bin)
    const log = join(home, 'log')
    // the fake claude binary logs its args and the env that matters
    writeFileSync(join(bin, 'claude'), `#!/bin/sh\n{ printf 'arg:%s\\n' "$@"; echo "cfg:$CLAUDE_CONFIG_DIR"; echo "lo:$FLEET_LOADOUT"; } >> "${log}"\n`)
    chmodSync(join(bin, 'claude'), 0o755)
    // a fleet checkout whose loadout adds one env var and --settings
    const repo = join(home, 'repo')
    const fleet = fakeFleet(join(repo, 'plugins', 'fleet'))
    writeFileSync(
      join(fleet, 'scripts', 'loadout.mjs'),
      failLoadout
        ? `export async function main(a, ctx) { ctx.err('loadout: error: bad'); return 1 }\n`
        : `export async function main(a, ctx) { return ctx.spawn('claude', ['--settings', '{"x":"it\\'s"}', ...a.slice(3)], { ...process.env, FLEET_LOADOUT: 'base' }) }\n`,
    )
    const launcher = join(home, 'share', 'fleet-claude.mjs')
    mkdirSync(dirname(launcher))
    writeFileSync(launcher, readFileSync(LAUNCHER_SRC, 'utf8'))
    const env = { HOME: home, PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin` }
    const readLog = () => (existsSync(log) ? readFileSync(log, 'utf8') : '')
    return { home, repo, launcher, env, readLog }
  }
  const shim = {
    sh: (home) => `claude() { export CLAUDE_CONFIG_DIR="${home}/acct"; command claude --shim "$@"; }`,
    fish: (home) => `function claude; set -gx CLAUDE_CONFIG_DIR "${home}/acct"; command claude --shim $argv; end`,
  }
  const shells = [
    ['zsh', ['-f', '-c']],
    ['bash', ['--norc', '--noprofile', '-c']],
    ['fish', ['--no-config', '-c']],
  ]
  for (const [sh, flags] of shells) {
    const path = which(sh)
    const opts = { skip: path ? false : `${sh} not installed` }
    const run = (s, { withShim, script }) => {
      const rc = join(s.home, 'rc')
      writeFileSync(rc, `${withShim ? `${shim[sh === 'fish' ? 'fish' : 'sh'](s.home)}\n` : ''}${block(sh, s.launcher)}\n`)
      return spawnSync(path, [...flags, `source ${rc}; source ${rc}; ${script}`], { cwd: s.repo, env: s.env, encoding: 'utf8' })
    }

    it(`${sh}: with a shim, launches through it with the loadout's env and args, leaking nothing`, opts, () => {
      const s = scene()
      const r = run(s, { withShim: true, script: `claude -c 'a b'; echo "after:$FLEET_LOADOUT"` })
      assert.equal(r.status, 0, r.stderr)
      assert.equal(s.readLog(), `arg:--shim\narg:--settings\narg:{"x":"it's"}\narg:-c\narg:a b\ncfg:${s.home}/acct\nlo:base\n`)
      assert.match(r.stdout, /^after:$/m)
    })

    it(`${sh}: with a shim and a failing loadout, the shim runs with the original args`, opts, () => {
      const s = scene({ failLoadout: true })
      const r = run(s, { withShim: true, script: `claude -c` })
      assert.equal(s.readLog(), `arg:--shim\narg:-c\ncfg:${s.home}/acct\nlo:\n`)
      assert.match(r.stderr, /starting your claude function without the loadout/)
    })

    it(`${sh}: with no shim, behaviour is unchanged (launcher runs claude itself)`, opts, () => {
      const s = scene()
      const r = run(s, { withShim: false, script: `claude -c` })
      assert.equal(r.status, 0, r.stderr)
      assert.equal(s.readLog(), `arg:--settings\narg:{"x":"it's"}\narg:-c\ncfg:\nlo:base\n`)
    })
  }
})
