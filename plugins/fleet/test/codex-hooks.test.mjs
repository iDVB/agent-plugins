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
/** The extras stop hook first checks the voice server's pid file in sh (#570). */
const VOICE_GUARD = 'f="$HOME/.config/fleet-voice/server.pid"; [ -f "$f" ] && read p < "$f" && kill -0 "$p" 2>/dev/null || exit 0; '
const parse = (cmd) => /^node "\$PLUGIN_ROOT\/run\.mjs" (fleet|guard|extras) ([^\s;]+)/.exec(cmd)

describe('codex-hooks', () => {
  it('every hook runs a real script of fleet, guard or extras through run.mjs, labelled with its plugin', () => {
    assert.ok(all.length >= 10)
    for (const h of all) {
      const m = parse(h.command.startsWith(VOICE_GUARD) ? h.command.slice(VOICE_GUARD.length) : h.command)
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

describe('the talk stop hook starts no node without a live voice server (#570)', () => {
  const claude = JSON.parse(readFileSync(join(PLUGINS, 'extras', 'hooks', 'hooks.json'), 'utf8')).hooks.UserPromptSubmit[0].hooks[0]
  const codex = all.find((h) => h.event === 'UserPromptSubmit' && h.command.includes('stop-hook.mjs'))
  /** Runs a hook command in sh with a fake node that only leaves a mark; pid: none, or what the file holds. */
  const run = (command, pid) => {
    const dir = mkdtempSync(join(tmpdir(), 'voice-hook-'))
    mkdirSync(join(dir, 'bin'))
    writeFileSync(join(dir, 'bin', 'node'), `#!/bin/sh\ntouch "${dir}/ran"\n`, { mode: 0o755 })
    if (pid !== undefined) {
      mkdirSync(join(dir, '.config', 'fleet-voice'), { recursive: true })
      writeFileSync(join(dir, '.config', 'fleet-voice', 'server.pid'), `${pid}\n`)
    }
    const env = { ...process.env, HOME: dir, PATH: `${dir}/bin:${process.env.PATH}`, PLUGIN_ROOT: dir, CLAUDE_PLUGIN_ROOT: dir }
    const r = spawnSync('/bin/sh', ['-c', command], { env, input: '{}' })
    return { status: r.status, ran: existsSync(join(dir, 'ran')) }
  }
  for (const [name, h] of [['Claude', claude], ['Codex', codex]]) {
    it(`${name}: guarded the same way, 5 s timeout`, () => {
      assert.ok(h.command.startsWith(VOICE_GUARD), h.command)
      assert.equal(h.timeout, 5)
    })
    it(`${name}: no pid file, or a dead pid, exits 0 without node; a live server runs it`, () => {
      assert.deepEqual(run(h.command), { status: 0, ran: false })
      assert.deepEqual(run(h.command, 'not-a-pid'), { status: 0, ran: false })
      const dead = spawnSync('/bin/sh', ['-c', 'echo $$'], { encoding: 'utf8' }).stdout.trim()
      assert.deepEqual(run(h.command, dead), { status: 0, ran: false })
      assert.deepEqual(run(h.command, process.pid), { status: 0, ran: true })
    })
  }
})
