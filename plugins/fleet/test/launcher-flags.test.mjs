import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import { emitFor, main as launch, splitLaunchArgs } from '../bin/fleet-claude.mjs'

/** A repo with a fleet checkout; the launcher under test is that checkout's own file, so there is no hand-off. */
function scene() {
  const home = mkdtempSync(join(tmpdir(), 'fleet-flags-'))
  const repo = join(home, 'repo')
  const fleet = join(repo, 'plugins', 'fleet')
  for (const d of ['scripts', 'bin', '.claude-plugin']) mkdirSync(join(fleet, d), { recursive: true })
  writeFileSync(join(fleet, 'scripts', 'loadout.mjs'), '')
  writeFileSync(join(fleet, 'bin', 'fleet-claude.mjs'), '')
  writeFileSync(join(fleet, '.claude-plugin', 'plugin.json'), '{"name":"fleet","version":"9.0.0"}')
  writeFileSync(join(repo, 'fleet.config.json'), '{}')
  return { home, repo, self: join(fleet, 'bin', 'fleet-claude.mjs') }
}

async function run(argv, env = {}) {
  const s = scene()
  const execs = []
  const spawned = []
  const errs = []
  const writes = []
  const status = await launch(argv, {
    cwd: s.repo,
    home: s.home,
    env,
    self: s.self,
    err: (l) => errs.push(l),
    write: (t) => writes.push(t),
    spawn: (cmd, a) => (spawned.push([cmd, ...a]), 0),
    load: async () => ({
      main: async (a, ctx) => {
        execs.push(a)
        const rest = a.slice(a.indexOf('--') + 2)
        return ctx.spawn('claude', ['--settings', '{}', ...rest], { FLEET_LOADOUT: 'x' })
      },
    }),
  })
  return { status, execs, spawned, errs, writes }
}

describe('launcher loadout flags (#396)', () => {
  it('splits fleet flags from claude args, in any position, with = or a separate value', () => {
    assert.deepEqual(splitLaunchArgs(['-l', 'coordinator', '-c']), { fleet: ['--loadout', 'coordinator'], claude: ['-c'] })
    assert.deepEqual(splitLaunchArgs(['-c', '--loadout=base+browser', '--model', 'm']), {
      fleet: ['--loadout', 'base+browser'],
      claude: ['-c', '--model', 'm'],
    })
    assert.deepEqual(splitLaunchArgs(['--role', 'coordinator', '--add', 'mcp:x', '--trim=tools:Monitor']), {
      fleet: ['--role', 'coordinator', '--add', 'mcp:x', '--trim', 'tools:Monitor'],
      claude: [],
    })
  })

  it('leaves everything after -- and a flag with no value to claude', () => {
    assert.deepEqual(splitLaunchArgs(['-c', '--', '-l', 'x']), { fleet: [], claude: ['-c', '--', '-l', 'x'] })
    assert.deepEqual(splitLaunchArgs(['-p', 'hi', '-l']), { fleet: [], claude: ['-p', 'hi', '-l'] })
  })

  it('passes the flags to loadout exec and never to claude', async () => {
    const r = await run(['-l', 'coordinator', '-c'])
    assert.deepEqual(r.execs, [['exec', '--loadout', 'coordinator', '--', 'claude', '-c']])
    assert.deepEqual(r.spawned, [['claude', '--settings', '{}', '-c']])
  })

  it('emit mode (an account shim) prints claude args without the fleet flags', async () => {
    const r = await run(['--emit=sh', '--', '--role', 'coordinator', '-c'])
    assert.deepEqual(r.execs, [['exec', '--role', 'coordinator', '--', 'claude', '-c']])
    assert.match(r.writes.join(''), /set -- '--settings' '\{\}' '-c'/)
    assert.doesNotMatch(r.writes.join(''), /coordinator/)
  })

  it('with the launcher off, strips the flags, says they were ignored, and starts plain claude', async () => {
    const r = await run(['-l', 'coordinator', '-c'], { FLEET_LAUNCHER: 'off' })
    assert.deepEqual(r.spawned, [['claude', '-c']])
    assert.match(r.errs.join('\n'), /--loadout coordinator ignored/)
    const e = await run(['--emit=sh', '--', '-l', 'coordinator', '-c'], { FLEET_LAUNCHER: 'off' })
    assert.equal(e.writes.join(''), "set -- '-c'\n")
  })
})

describe('--emit=sh unsets what a launch removed (#449, #450)', () => {
  it('unsets CLAUDE_CONFIG_DIR (the default account chosen) and an inherited FLEET_AGENT_NAME; fish keeps its pairs', () => {
    const base = { CLAUDE_CONFIG_DIR: '/h/.claude-2', FLEET_AGENT_NAME: 'side-task', PATH: '/x', OTHER: 'y' }
    const env = { PATH: '/x', FLEET_LOADOUT: 'coordinator' }
    assert.equal(emitFor('sh', base, env, ['-c']), "unset CLAUDE_CONFIG_DIR\nunset FLEET_AGENT_NAME\nexport FLEET_LOADOUT='coordinator'\nset -- '-c'\n")
    assert.equal(emitFor('sh', { PATH: '/x' }, { PATH: '/x' }, []), 'set --\n')
    assert.equal(emitFor('fish', base, env, ['-c']), '1\0FLEET_LOADOUT=coordinator\0-c\0')
  })
})
