import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import { checkoutFleet, findFleet, installedFleet, main as launch } from '../bin/fleet-claude.mjs'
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

const tmp = () => mkdtempSync(join(tmpdir(), 'fleet-setup-'))
const fakeFleet = (root) => {
  mkdirSync(join(root, 'scripts'), { recursive: true })
  mkdirSync(join(root, '.claude-plugin'), { recursive: true })
  writeFileSync(join(root, 'scripts', 'loadout.mjs'), '')
  writeFileSync(join(root, '.claude-plugin', 'plugin.json'), '{"name":"fleet"}')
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
    assert.deepEqual(findFleet({ cwd: home, env: {}, home }), { root: b, from: 'installed' })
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

  it('prefers the checkout when run inside one', () => {
    const home = tmp()
    registry(home, {
      'fleet@m': [{ installPath: fakeFleet(join(home, 'inst')), version: '1.0.0' }],
    })
    const repo = join(home, 'repo')
    const co = fakeFleet(join(repo, 'plugins', 'fleet'))
    mkdirSync(join(repo, 'a', 'b'), { recursive: true })
    assert.equal(checkoutFleet(join(repo, 'a', 'b')), co)
    assert.deepEqual(findFleet({ cwd: join(repo, 'a', 'b'), env: {}, home }), {
      root: co,
      from: 'checkout',
    })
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
    assert.equal(
      r.errs.at(-1),
      'fleet-claude: loadout failed before launch (exit 1); starting plain claude',
    )
    r = await run(['x'], {
      cwd: home,
      home,
      load: async () => {
        throw new Error('boom')
      },
    })
    assert.deepEqual(r.calls, [['claude', 'x']])
    assert.match(r.errs[0], /can't load fleet's loadout \(boom\)/)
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
    assert.match(f, /^function claude; .*command claude \$argv; end; end$/m)
    assert.ok(f.startsWith(BEGIN) && f.endsWith(END))
  })
})

describe('loadout setup (temp rc only)', () => {
  const cli = async (args, home) => {
    const out = []
    const status = await main(['setup', ...args], {
      home,
      env: { SHELL: '/bin/zsh' },
      out: (s) => out.push(s),
      err: (s) => out.push(s),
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
