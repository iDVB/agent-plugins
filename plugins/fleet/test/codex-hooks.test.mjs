// #472: one Codex-only plugin holds the hooks of fleet, guard and extras and runs the newest installed script, so a
// fleet or guard release no longer changes what Codex trusts.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

const HERE = fileURLToPath(new URL('../../codex-hooks/', import.meta.url))
const PLUGINS = join(HERE, '..')
const hooks = JSON.parse(readFileSync(join(HERE, 'hooks', 'codex.json'), 'utf8')).hooks
const all = Object.entries(hooks).flatMap(([event, groups]) => groups.flatMap((g) => g.hooks.map((h) => ({ event, ...h }))))
const parse = (cmd) => /^node "\$PLUGIN_ROOT\/run\.mjs" (fleet|guard|extras) ([^\s;]+)/.exec(cmd)

describe('codex-hooks', () => {
  it('every hook runs a real script of fleet, guard or extras through run.mjs, labelled with its plugin', () => {
    assert.ok(all.length >= 10)
    for (const h of all) {
      const m = parse(h.command)
      assert.ok(m, h.command)
      assert.ok(existsSync(join(PLUGINS, m[1], m[2])), `${m[1]}/${m[2]} is missing`)
      assert.match(h.command, /; exit 0$/)
      assert.match(h.statusMessage ?? '', new RegExp(`^${m[1]}: \\S`), `${h.event}: ${h.command}`)
    }
  })

  it('the guard asks and redaction are there', () => {
    assert.ok(all.some((h) => h.event === 'PreToolUse' && h.command.includes('guard secret-guard/pretooluse.mjs --harness codex')))
    assert.ok(all.some((h) => h.event === 'PostToolUse' && h.command.includes('guard secret-guard/posttooluse.mjs --harness codex')))
  })

  it('fleet, guard and extras declare no Codex hooks of their own (only this plugin is trusted)', () => {
    for (const p of ['fleet', 'guard', 'extras']) {
      const m = JSON.parse(readFileSync(join(PLUGINS, p, 'plugin.json'), 'utf8'))
      assert.equal(m.extensions?.['com.openai']?.hooks, undefined, p)
    }
    const m = JSON.parse(readFileSync(join(HERE, 'plugin.json'), 'utf8'))
    assert.equal(m.extensions['com.openai'].hooks, './hooks/codex.json')
  })

  function install({ guardEnabled = true } = {}) {
    const home = mkdtempSync(join(tmpdir(), 'codex-home-'))
    const market = join(home, 'plugins', 'cache', 'mk')
    mkdirSync(join(market, 'codex-hooks', '1.0.0'), { recursive: true })
    cpSync(join(HERE, 'run.mjs'), join(market, 'codex-hooks', '1.0.0', 'run.mjs'))
    for (const v of ['0.9.0', '0.10.0']) {
      mkdirSync(join(market, 'guard', v, 'scripts'), { recursive: true })
      writeFileSync(join(market, 'guard', v, 'scripts', 'echo.mjs'), `process.stdin.on('data',d=>process.stdout.write('${v} '+process.env.PLUGIN_ROOT.endsWith('${v}')+' '+process.argv[2]+' '+d))`)
    }
    writeFileSync(join(home, 'config.toml'), `[plugins."guard@mk"]\nenabled = ${guardEnabled}\n`)
    const run = (...args) =>
      spawnSync(process.execPath, [join(market, 'codex-hooks', '1.0.0', 'run.mjs'), ...args], { input: 'in', encoding: 'utf8', env: { ...process.env, CODEX_HOME: home } })
    return run
  }

  it('runs the newest installed version (0.10.0 over 0.9.0) with stdin, args and its PLUGIN_ROOT', () => {
    const r = install()('guard', 'scripts/echo.mjs', 'arg')
    assert.equal(r.status, 0)
    assert.equal(r.stdout, '0.10.0 true arg in')
  })

  it('skips a plugin switched off in config.toml, one not installed, and a missing script; always exits 0', () => {
    assert.equal(install({ guardEnabled: false })('guard', 'scripts/echo.mjs').stdout, '')
    const run = install()
    assert.deepEqual([run('fleet', 'scripts/echo.mjs').stdout, run('guard', 'scripts/nope.mjs').status], ['', 0])
  })
})
