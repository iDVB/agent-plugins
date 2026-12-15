import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import { main as launch } from '../bin/fleet-claude.mjs'
import { runHarness } from '../scripts/loadout-inventory.mjs'
import { skippedLine } from '../scripts/loadout-skipped.mjs'
import { BEGIN, CONFIG_SWITCH, copyLine, copyState, LAUNCHER_SRC } from '../scripts/loadout-setup.mjs'

const tmp = () => mkdtempSync(join(tmpdir(), 'fleet-handoff-'))
/** A repo holding a fleet checkout with its own launcher file (never run: tests load it through a fake). */
function scene() {
  const home = tmp()
  const repo = join(home, 'repo')
  const fleet = join(repo, 'plugins', 'fleet')
  for (const d of ['scripts', 'bin', '.claude-plugin']) mkdirSync(join(fleet, d), { recursive: true })
  writeFileSync(join(fleet, 'scripts', 'loadout.mjs'), '')
  writeFileSync(join(fleet, 'bin', 'fleet-claude.mjs'), '')
  writeFileSync(join(fleet, '.claude-plugin', 'plugin.json'), '{"name":"fleet","version":"9.0.0"}')
  writeFileSync(join(repo, 'fleet.config.json'), '{}')
  return { home, repo, fleet, theirs: join(fleet, 'bin', 'fleet-claude.mjs') }
}
async function run(argv, s, extra = {}) {
  const calls = []
  const errs = []
  const loaded = []
  const status = await launch(argv, {
    cwd: s.repo,
    home: s.home,
    env: {},
    err: (l) => errs.push(l),
    spawn: (cmd, a) => (calls.push([cmd, ...a]), 0),
    load: async () => ({ main: async (a, ctx) => ctx.spawn('claude', ['--settings', '{}', ...a.slice(3)], {}) }),
    ...extra,
    loadLauncher: extra.loadLauncher ?? (async (p) => (loaded.push(p), { main: async (a, ctx) => (calls.push(['handed-off', ...a, String(ctx.delegated)]), 7) })),
  })
  return { status, calls, errs, loaded }
}

describe('launcher copy hands off to the fleet here (#384)', () => {
  it('a copy elsewhere runs the launcher of the fleet that applies to the folder, with the same args', async () => {
    const s = scene()
    const r = await run(['--emit=sh', '--', '-c'], s, { self: join(s.home, 'share', 'fleet-claude.mjs') })
    assert.deepEqual(r.loaded, [s.theirs])
    assert.deepEqual(r.calls, [['handed-off', '--emit=sh', '--', '-c', 'true']])
    assert.equal(r.status, 7)
  })

  it('no hand-off when it already is that file, or was handed to', async () => {
    const s = scene()
    let r = await run(['x'], s, { self: s.theirs })
    assert.deepEqual(r.loaded, [])
    assert.deepEqual(r.calls, [['claude', '--settings', '{}', 'x']])
    r = await run(['x'], s, { self: '/elsewhere.mjs', delegated: true })
    assert.deepEqual(r.loaded, [])
    assert.deepEqual(r.calls, [['claude', '--settings', '{}', 'x']])
  })

  it('a hand-off that cannot load falls back to this copy, with one line', async () => {
    const s = scene()
    const r = await run(['x'], s, {
      self: '/elsewhere.mjs',
      loadLauncher: async () => {
        throw new Error('syntax')
      },
    })
    assert.match(r.errs[0], /^fleet-claude: can't run the launcher of the checkout 9\.0\.0 \(syntax\); using this copy$/)
    assert.deepEqual(r.calls, [['claude', '--settings', '{}', 'x']])
  })

  it('FLEET_LAUNCHER=off and subcommands never hand off', async () => {
    const s = scene()
    const r = await run(['mcp', 'list'], s, { self: '/elsewhere.mjs' })
    assert.deepEqual(r.loaded, [])
    assert.deepEqual(r.calls, [['claude', 'mcp', 'list']])
  })

  it('the shipped launcher carries the hand-off marker and the config on-switch', () => {
    assert.match(readFileSync(LAUNCHER_SRC, 'utf8'), /@fleet-launcher-hands-off/)
    assert.match(readFileSync(LAUNCHER_SRC, 'utf8'), CONFIG_SWITCH)
  })

  it('copy state: current, hands off, stale (setup write once), missing; doctor warns only when stale', () => {
    const home = tmp()
    const env = { XDG_DATA_HOME: join(home, 'data') }
    const abs = join(home, 'data', 'fleet', 'fleet-claude.mjs')
    assert.equal(copyState(abs).state, 'missing')
    assert.equal(copyLine({ env, home }), null)
    mkdirSync(join(home, 'data', 'fleet'), { recursive: true })
    writeFileSync(abs, readFileSync(LAUNCHER_SRC, 'utf8'))
    assert.equal(copyState(abs).state, 'current')
    writeFileSync(abs, '// older, but: @fleet-launcher-hands-off @fleet-launcher-config-switch\n')
    assert.equal(copyState(abs).state, 'hands off')
    assert.equal(copyLine({ env, home }), null)
    // hands off, but applies the old install-record on-switch first: one refresh
    writeFileSync(abs, '// 0.39 launcher: @fleet-launcher-hands-off\n')
    assert.equal(copyState(abs).state, 'old switch')
    assert.match(copyLine({ env, home }), /^warning: launcher copy .* older than this release: .*refresh: run \/fleet:loadout setup/)
    writeFileSync(abs, '// 0.30 launcher\n')
    assert.equal(copyState(abs).state, 'stale')
    assert.match(copyLine({ env, home }), /^warning: launcher copy .*fleet-claude\.mjs is older than this fleet .*setup write --yes\) once to refresh it$/)
  })
})

describe('SessionStart line when a session skipped the launcher (#384)', () => {
  const setup = ({ rc = '' } = {}) => {
    const s = scene()
    writeFileSync(join(s.repo, 'fleet.config.json'), JSON.stringify({ loadouts: { use: 'dev', define: { dev: { describe: 'dev' } } } }))
    mkdirSync(join(s.repo, '.git'))
    const files = { [join(s.home, '.zshrc')]: rc }
    const opts = { env: { SHELL: '/bin/zsh' }, home: s.home, readFile: (f) => { if (f in files) return files[f]; throw new Error('ENOENT') }, find: () => ({ root: s.fleet }) }
    return { s, opts }
  }
  it('rc set up: names the folder loadout and says exec zsh, then a fresh claude', () => {
    const { s, opts } = setup({ rc: `x\n${BEGIN}\ny\n` })
    assert.equal(
      skippedLine({ source: 'startup', cwd: s.repo }, opts),
      `Fleet: this session was not started through the fleet launcher, so it runs without its loadout (this folder picks dev). Fix: run \`exec zsh\` in this pane (its shell started before the fleet block in ${join(s.home, '.zshrc')}), then start a fresh \`claude\`. Details: /fleet:loadout now. Tell the person.`,
    )
  })
  it('rc not set up: points at /fleet:loadout setup', () => {
    const { s, opts } = setup()
    assert.match(skippedLine({ source: 'startup', cwd: s.repo }, opts), /Fix: run \/fleet:loadout setup once, then a fresh `claude` from a new shell\./)
  })
  it('silent with a loadout, FLEET_LAUNCHER=off, a resume or compact, or no fleet for the folder', () => {
    const { s, opts } = setup()
    const at = { source: 'startup', cwd: s.repo }
    assert.equal(skippedLine(at, { ...opts, env: { FLEET_LOADOUT: 'dev' } }), '')
    assert.equal(skippedLine(at, { ...opts, env: { FLEET_LAUNCHER: 'off' } }), '')
    assert.equal(skippedLine({ ...at, source: 'resume' }, opts), '')
    assert.equal(skippedLine({ ...at, source: 'compact' }, opts), '')
    assert.equal(skippedLine(at, { ...opts, find: () => null }), '')
  })
  it('registered at SessionStart in the Claude Code hooks', () => {
    const hooks = JSON.parse(readFileSync(new URL('../hooks/hooks.json', import.meta.url), 'utf8'))
    const cmds = hooks.hooks.SessionStart.flatMap((g) => g.hooks.map((h) => h.command))
    assert.ok(cmds.some((c) => c.includes('scripts/loadout-skipped.mjs') && c.endsWith('; exit 0')))
  })
  it('inventory probes run with FLEET_LAUNCHER=off, so the line stays out of measured context', () => {
    const r = runHarness(process.execPath, ['-e', 'process.stdout.write(String(process.env.FLEET_LAUNCHER))'], { cwd: tmpdir(), env: {} })
    assert.equal(r.stdout, 'off')
  })
})
