import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import { compileClaude } from '../scripts/loadout-compile.mjs'
import { harnessOf, startCommand } from '../scripts/loadout-now.mjs'
import { loadLayers, loadoutSig, resolveLoadout } from '../scripts/loadout-resolve.mjs'
import { main } from '../scripts/loadout.mjs'

const write = (file, value) => {
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value))
}
const REPO = {
  use: 'dev',
  roles: { coordinator: 'coordinator', worker: 'dev' },
  define: {
    dev: { describe: 'dev worker', add: { skills: ['platform'] } },
    coordinator: { extends: 'dev', add: { hooks: ['usage'] }, spawn: ['dev', 'mail'] },
    mail: { describe: 'add-on: the mail server', when: 'mail questions' },
  },
}
function fixture(repo = REPO) {
  const root = mkdtempSync(join(tmpdir(), 'loadout-now-'))
  const fx = { home: join(root, 'home'), cwd: join(root, 'repo'), env: {} }
  mkdirSync(join(fx.cwd, '.git'), { recursive: true })
  mkdirSync(fx.home, { recursive: true })
  write(join(fx.cwd, 'fleet.config.json'), { loadouts: repo })
  return fx
}
/** The env `loadout exec` would give a session launched here now (fake: no inventory, no claude). */
const launchEnv = (fx, session) =>
  compileClaude(resolveLoadout(loadLayers(fx), session), null, {
    agentName: session.name,
    coordinator: session.coordinator,
  }).env
async function now(fx, env, extra = []) {
  const out = []
  const code = await main(['now', ...extra], {
    ...fx,
    env,
    bin: '/fleet/bin/loadout',
    out: (s) => out.push(s),
    err: (s) => out.push(`ERR ${s}`),
  })
  return { code, text: out.join('\n') }
}

describe('loadout now (#383)', () => {
  it('a coordinator session: name, how chosen, role, coordinator, what it switches, what stacks, the start command', async () => {
    const fx = fixture()
    const env = launchEnv(fx, { role: 'coordinator', name: 'lead', coordinator: 'boss' })
    assert.equal(env.FLEET_LOADOUT_BY, 'repo')
    assert.match(env.FLEET_LOADOUT_SIG, /^[0-9a-f]{12}$/)
    const { code, text } = await now(fx, env)
    assert.equal(code, 0)
    assert.match(
      text,
      /^loadout: coordinator \(started through the launcher; how chosen: the repo config for role coordinator \(.*fleet\.config\.json\)\)/,
    )
    assert.match(
      text,
      /role: coordinator · agent name: lead · coordinator: boss · add-ons: none · launch flags: none/,
    )
    assert.match(text, /^chain: base → dev → coordinator$/m)
    assert.match(text, /^hooks: .*usage/m)
    assert.match(text, /^ {2}\+mail: add-on: the mail server \(when: mail questions\)$/m)
    assert.doesNotMatch(text, /^ {2}\+dev:/m, 'a loadout already in the chain is not offered')
    assert.match(
      text,
      /add one to this session, conversation kept: \/fleet\/bin\/loadout add <loadout>/,
    )
    assert.doesNotMatch(text, /changed since launch|now picks/)
    assert.match(text, /^not checked: which tools and MCP servers actually connected/m)
  })

  it('a session not started through the launcher says so, how to fix it, and what the folder would pick', async () => {
    const fx = fixture()
    const { code, text } = await now(fx, {})
    assert.equal(code, 0)
    assert.match(text, /^loadout: none: this session was not started through the launcher/)
    assert.match(text, /role: none · agent name: none · coordinator: none · add-ons: none/)
    assert.match(
      text,
      /fix: run \/fleet:loadout setup once .* \/fleet\/bin\/loadout exec dev -- claude/,
    )
    assert.match(text, /^this folder would pick: dev \(the repo config/m)
    assert.match(text, /^skills: platform$/m)
    assert.match(text, /^not checked:/m)
  })

  it('a folder that now picks another loadout (use edited since launch)', async () => {
    const fx = fixture()
    const env = launchEnv(fx, {})
    write(join(fx.cwd, 'fleet.config.json'), { loadouts: { ...REPO, use: 'mail' } })
    const { text } = await now(fx, env)
    assert.match(text, /^loadout: dev /)
    assert.match(
      text,
      /^this folder now picks mail \(the repo config .*\), not dev: the config changed since launch\. Start fresh on it: claude -l mail$/m,
    )
    assert.doesNotMatch(text, /changed since launch: /)
  })

  it('a session restarted with `loadout add` is not reported as a config change', async () => {
    const fx = fixture()
    const env = { ...launchEnv(fx, { loadout: 'dev+mail' }), FLEET_LOADOUT_BY: 'role' }
    const { text } = await now(fx, env)
    assert.match(text, /^this folder picks dev; this session added mail \(loadout add\)$/m)
    assert.doesNotMatch(text, /the config changed since launch/)
  })

  it('browser on lists claude-in-chrome on the mcp line', async () => {
    const fx = fixture()
    write(join(fx.cwd, 'fleet.config.json'), { loadouts: { ...REPO, define: { ...REPO.define, dev: { ...REPO.define.dev, browser: true } } } })
    const { text } = await now(fx, launchEnv(fx, {}))
    assert.match(text, /^mcp: .*claude-in-chrome/m)
  })

  it('a name given at launch is not reported as a config change', async () => {
    const fx = fixture()
    const { text } = await now(fx, launchEnv(fx, { loadout: 'mail' }))
    assert.match(text, /how chosen: named at launch/)
    assert.match(text, /^this folder alone would pick dev .*named mail at launch$/m)
  })

  it('a definition edited since launch: same name, different fingerprint', async () => {
    const fx = fixture()
    const env = launchEnv(fx, {})
    write(join(fx.cwd, 'fleet.config.json'), {
      loadouts: {
        ...REPO,
        define: { ...REPO.define, dev: { add: { skills: ['platform', 'review'] } } },
      },
    })
    const { text } = await now(fx, env)
    assert.match(
      text,
      /^changed since launch: dev resolves differently today .* Start fresh to get it: claude -l dev$/m,
    )
  })

  it('launch flags round-trip: --add/--trim recorded, so an unchanged config is not flagged', async () => {
    const fx = fixture()
    const env = launchEnv(fx, { add: ['skills:extra'], trim: ['skills:platform'] })
    assert.equal(env.FLEET_LOADOUT_ADD, 'skills:extra')
    assert.equal(env.FLEET_LOADOUT_TRIM, 'skills:platform')
    const { text } = await now(fx, env)
    assert.match(text, /launch flags: --add skills:extra --trim skills:platform/)
    assert.doesNotMatch(text, /changed since launch/)
  })

  it('an older launcher (no fingerprint) says the change check is unknown', async () => {
    const fx = fixture()
    const { FLEET_LOADOUT_SIG, FLEET_LOADOUT_BY, ...env } = launchEnv(fx, {})
    const { text } = await now(fx, env)
    assert.match(text, /how chosen: not recorded/)
    assert.match(text, /^changed since launch: unknown/m)
  })

  it('Codex: detected from its env, or --harness; the start command names codex', async () => {
    assert.equal(harnessOf({ CODEX_THREAD_ID: 'x' }), 'codex')
    assert.equal(harnessOf({ CLAUDECODE: '1' }), 'claude')
    const fx = fixture()
    const { text } = await now(fx, { ...launchEnv(fx, {}), CODEX_THREAD_ID: 't1' })
    assert.match(text, /bin\/loadout add <loadout> \(#441\)$/m)
    assert.match((await now(fx, {}, ['--harness', 'codex'])).text, /exec dev -- codex$/m)
    assert.equal(startCommand('a b', { bin: '/x', launcher: false }), "/x exec 'a b' -- claude")
  })

  it('through the launcher the start command is the short claude -l form (#396); a worker keeps the long one', () => {
    assert.equal(
      startCommand('coordinator', { role: 'coordinator', bin: '/x' }),
      'claude -l coordinator',
    )
    assert.equal(startCommand('dev+<loadout>', { bin: '/x' }), "claude -l 'dev+<loadout>'")
    assert.equal(
      startCommand('dev', { role: 'worker', coordinator: 'boss', bin: '/x' }),
      '/x exec dev --role worker --coordinator boss -- claude',
    )
  })

  it('the launch record names are reserved: a loadout env cannot set them', () => {
    const fx = fixture({ ...REPO, env: { FLEET_LOADOUT_SIG: 'x' } })
    assert.match(
      resolveLoadout(loadLayers(fx), {}).errors.join('\n'),
      /"FLEET_LOADOUT_SIG" is set by the launcher/,
    )
  })

  it('the fingerprint ignores item order and follows what is switched', () => {
    const fx = fixture()
    const r = resolveLoadout(loadLayers(fx), {})
    assert.equal(loadoutSig(r), loadoutSig(resolveLoadout(loadLayers(fx), {})))
    assert.notEqual(
      loadoutSig(r),
      loadoutSig(resolveLoadout(loadLayers(fx), { add: ['skills:extra'] })),
    )
  })

  it('the skill runs the script and forbids reading the environment; the router names loadouts', () => {
    const skill = readFileSync(new URL('../skills/loadout/SKILL.md', import.meta.url), 'utf8')
    assert.match(skill, /disable-model-invocation: true/)
    assert.match(skill, /L now/)
    assert.match(skill, /[Nn]ever read the environment/)
    const router = readFileSync(new URL('../skills/fleet/SKILL.md', import.meta.url), 'utf8')
    assert.match(
      router.split('\n').find((l) => l.startsWith('description:')),
      /which loadout is loaded/,
    )
  })
})
