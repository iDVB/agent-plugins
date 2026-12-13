import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import { FORBIDDEN_FLAGS, FORBIDDEN_SETTINGS, compileClaude, compileEnvOnly } from '../scripts/loadout-compile.mjs'
import { METRICS_FILE, parseProbe } from '../scripts/loadout-inventory.mjs'
import { doctorInventory, main } from '../scripts/loadout.mjs'
import { loadLayers, resolveLoadout } from '../scripts/loadout-resolve.mjs'
import { fixture } from './loadout-resolve.test.mjs'

const INV = {
  version: '9.9.9',
  at: '2026-01-01T00:00:00Z',
  tools: ['Bash', 'Read', 'Edit', 'Workflow', 'Monitor', 'CronCreate', 'Skill'],
  skills: ['whatnow', 'platform', 'code-review', 'simplify', 'workflow-authoring', 'loop', 'fleet:fleet', 'guard:doppler', 'extras:talk'],
  plugins: [
    { name: 'fleet', id: 'fleet@market', path: null },
    { name: 'guard', id: 'guard@market', path: null },
    { name: 'extras', id: 'extras@market', path: null },
    { name: 'cc-plugin-x', id: 'cc-plugin-x@builtin', path: 'builtin' },
  ],
  installed: [{ name: 'memory-plugin', id: 'memory-plugin@example', path: null }],
  mcp: [{ name: 'docs-server', source: 'project', status: 'connected' }],
}
const compileIn = (fx, session = {}, opts = {}) => {
  const r = resolveLoadout(loadLayers(fx), session)
  return compileClaude(r, INV, { mcpJson: { mcpServers: { 'docs-server': { type: 'http', url: 'https://docs.example.com/mcp' } } }, env: {}, ...opts })
}

describe('Claude compiler', () => {
  it('compiles the base to an off-list: plugins, skills, tools, no servers, no connectors', () => {
    const c = compileIn(fixture({ user: null, repo: null }), {}, { agentName: 'fe-test', coordinator: 'coord' })
    assert.deepEqual(c.errors, [])
    const s = c.settings
    assert.deepEqual(JSON.parse(c.args[1]), s)
    assert.deepEqual(s.env, { FLEET_LOADOUT: 'base', FLEET_LOADOUT_HOOKS: 'role,trials', FLEET_SPAWN: '', FLEET_AGENT_NAME: 'fe-test', FLEET_COORDINATOR: 'coord' })
    assert.deepEqual(s.enabledPlugins, { 'memory-plugin@example': false, 'fleet@market': true, 'guard@market': true, 'extras@market': false })
    assert.deepEqual(s.skillOverrides, { whatnow: 'off', platform: 'off', 'code-review': 'off', simplify: 'off', 'workflow-authoring': 'off', loop: 'off' })
    assert.deepEqual(s.permissions.deny.sort(), ['CronCreate', 'Monitor', 'Workflow'].concat(['CronDelete', 'CronList', 'DesignSync', 'RemoteTrigger', 'ScheduleWakeup', 'PushNotification', 'NotebookEdit', 'EnterWorktree', 'ExitWorktree', 'Artifact', 'ArtifactComments', 'ArtifactData', 'ReportFindings']).sort())
    assert.deepEqual(s.allowedMcpServers, [])
    assert.equal(s.disableClaudeAiConnectors, true)
    assert.deepEqual(c.args.slice(2), ['--no-chrome'])
    assert.equal(c.args[0], '--settings')
  })

  it('never emits a setting or flag that silences guard or widens the session', () => {
    for (const session of [{}, { loadout: 'dev+browser+security' }, { role: 'coordinator' }]) {
      const c = compileIn(fixture(), session)
      for (const k of FORBIDDEN_SETTINGS) assert.ok(!(k in c.settings), k)
      for (const f of FORBIDDEN_FLAGS) assert.ok(!c.args.includes(f), f)
    }
  })

  it('passes the spawn list to the guard as FLEET_SPAWN (#240)', () => {
    assert.equal(compileIn(fixture(), { role: 'coordinator' }).settings.env.FLEET_SPAWN, 'dev,big,security')
    assert.equal(compileIn(fixture(), { role: 'worker' }).settings.env.FLEET_SPAWN, '')
  })

  it('compiles the repo dev loadout: memory plugin, skill modes, MCP by URL, env selectors', () => {
    const c = compileIn(fixture(), { role: 'worker' })
    const s = c.settings
    assert.equal(s.env.FLEET_LOADOUT, 'dev')
    assert.equal(s.env.FLEET_ROLE, 'worker')
    assert.equal(s.env.MEMORY_ACCOUNT, 'personal')
    assert.equal(s.env.FLEET_LOADOUT_HOOKS, 'role,trials,platform-line')
    assert.equal(s.enabledPlugins['memory-plugin@example'], true)
    assert.equal(s.skillOverrides['code-review'], 'name-only')
    assert.equal(s.skillOverrides.whatnow, undefined)
    assert.equal(s.skillOverrides.platform, undefined)
    assert.deepEqual(s.allowedMcpServers, [{ serverUrl: 'https://memory.example.com/*' }, { serverUrl: 'https://docs.example.com/mcp' }])
  })

  it('browser and security add-ons; a connector keeps connectors on', () => {
    const c = compileIn(fixture({ repo: { define: { comms: { add: { mcp: ['mail'] } } } } }), { loadout: 'comms+browser+security' })
    assert.ok(c.args.includes('--chrome'))
    assert.equal(c.settings.enabledPlugins['claude-security@claude-plugins-official'], true)
    assert.ok(c.warnings.some((w) => /claude-security@claude-plugins-official is not installed here/.test(w)))
    assert.equal(c.settings.disableClaudeAiConnectors, undefined)
  })

  it('keeps a skill whose tool stays on (Workflow inlines workflow-authoring otherwise)', () => {
    const c = compileIn(fixture({ tree: { add: { tools: ['Workflow'] } } }))
    assert.ok(!c.settings.permissions.deny.includes('Workflow'))
    assert.equal(c.settings.skillOverrides['workflow-authoring'], undefined)
    assert.ok(c.warnings.some((w) => /kept skill workflow-authoring/.test(w)))
  })

  it('warns on plugin skills switched on one by one', () => {
    const c = compileIn(fixture(), { add: ['skills:extras:talk'] })
    assert.ok(c.warnings.some((w) => /extras:talk" belongs to a plugin: it follows its plugin/.test(w)))
    assert.equal(c.settings.env.FLEET_SKILLS_OFF, undefined)
  })

  it('denies one plugin skill a repo trims or nevers, and lists it in FLEET_SKILLS_OFF (#228)', () => {
    for (const repo of [{ trim: { skills: ['fleet:board=off'] } }, { never: { skills: ['fleet:board'] } }]) {
      const c = compileIn(fixture({ repo }))
      assert.ok(c.settings.permissions.deny.includes('Skill(fleet:board)'), JSON.stringify(repo))
      assert.equal(c.settings.env.FLEET_SKILLS_OFF, 'fleet:board')
      assert.equal(c.settings.enabledPlugins['fleet@market'], true)
      assert.equal(c.settings.skillOverrides['fleet:board'], undefined)
      assert.ok(!c.warnings.some((w) => /fleet:board/.test(w)), c.warnings.join('\n'))
    }
  })

  it('a session trim of a plugin skill works too; a plugin that is off needs no deny', () => {
    const c = compileIn(fixture(), { trim: ['skills:fleet:board'] })
    assert.ok(c.settings.permissions.deny.includes('Skill(fleet:board)'))
    const off = compileIn(fixture(), { trim: ['skills:extras:talk'] })
    assert.equal(off.settings.enabledPlugins['extras@market'], false)
    assert.ok(!(off.settings.permissions?.deny ?? []).includes('Skill(extras:talk)'))
    assert.equal(off.settings.env.FLEET_SKILLS_OFF, undefined)
  })

  it('a plugin-skill mode other than off is refused with a warning', () => {
    const c = compileIn(fixture(), { add: ['skills:fleet:board=name-only'] })
    assert.ok(c.warnings.some((w) => /only =off switches one plugin skill/.test(w)))
  })

  it('memory off / folder and rules excludes', () => {
    assert.equal(compileIn(fixture({ tree: { memory: 'off' } })).settings.autoMemoryEnabled, false)
    const c = compileIn(fixture({ tree: { memory: '/tmp/mem', rules: { exclude: ['**/x/CLAUDE.md'] } } }))
    assert.equal(c.settings.autoMemoryDirectory, '/tmp/mem')
    assert.deepEqual(c.settings.claudeMdExcludes, ['**/x/CLAUDE.md'])
  })

  it('portal bundles become --mcp-config plus an allowlist entry; an unset URL variable is reported', () => {
    const repo = { portal: { url: '${HUB_URL}' }, catalog: { mcp: { 'hub-dev': { bundle: 'dev' } } }, define: { work: { add: { mcp: ['hub-dev'] } } } }
    const fx = fixture({ repo })
    let c = compileIn(fx, { loadout: 'work' }, { env: { HUB_URL: 'https://hub.example.com' } })
    const i = c.args.indexOf('--mcp-config')
    assert.deepEqual(JSON.parse(c.args[i + 1]), { mcpServers: { 'hub-dev': { type: 'http', url: '${HUB_URL}/dev' } } })
    assert.deepEqual(c.settings.allowedMcpServers.at(-1), { serverUrl: 'https://hub.example.com/dev' })
    c = compileIn(fx, { loadout: 'work' }, { env: {} })
    assert.ok(c.warnings.some((w) => /portal URL variable unset/.test(w)))
  })

  it('Codex and Antigravity get env only, and say so', () => {
    const r = resolveLoadout(loadLayers(fixture()), {})
    const c = compileEnvOnly(r, 'codex')
    assert.equal(c.env.FLEET_LOADOUT, 'dev')
    assert.deepEqual(c.args, [])
    assert.ok(c.warnings.some((w) => /not applied on codex/.test(w)))
  })
})

describe('loadout exec, compile and measure', () => {
  const ctxFor = (fx, extra = {}) => ({ ...fx, inventory: () => INV, out: () => {}, err: () => {}, ...extra })

  it('exec prepends the compiled flags and sets the env', async () => {
    const calls = []
    const fx = fixture()
    const code = await main(['exec', 'dev+browser', '--coordinator', 'coord', '--', 'claude', '--name', 'fe-test', 'hello'], ctxFor(fx, { spawn: (...a) => (calls.push(a), 0) }))
    assert.equal(code, 0)
    const [cmd, args, env] = calls[0]
    assert.equal(cmd, 'claude')
    assert.equal(args[0], '--settings')
    assert.deepEqual(args.slice(2), ['--chrome', '--name', 'fe-test', 'hello'])
    assert.equal(env.FLEET_LOADOUT, 'dev+browser')
    assert.equal(env.FLEET_AGENT_NAME, 'fe-test')
    assert.equal(JSON.parse(args[1]).env.FLEET_COORDINATOR, 'coord')
  })

  it('exec refuses flags the loadout owns, and errors in the loadout', async () => {
    const errs = []
    const ctx = ctxFor(fixture(), { spawn: () => assert.fail('must not start'), err: (s) => errs.push(s) })
    assert.equal(await main(['exec', '--', 'claude', '--settings', '{}'], ctx), 1)
    assert.equal(await main(['exec', '--', 'claude', '--bare'], ctx), 1)
    assert.equal(await main(['exec', 'nope', '--', 'claude'], ctx), 1)
    assert.ok(errs.some((e) => /--settings: the loadout sets these/.test(e)))
    assert.ok(errs.some((e) => /unknown loadout "nope"/.test(e)))
  })

  it('compile --format shell quotes the settings', async () => {
    const out = []
    assert.equal(await main(['compile', 'base', '--format', 'shell'], ctxFor(fixture({ user: null, repo: null }), { out: (s) => out.push(s) })), 0)
    assert.match(out[0], /^--settings '\{"env":\{"FLEET_LOADOUT":"base"/)
    assert.match(out[0], / --no-chrome$/)
  })

  it('measure logs composition and real rows and flags the base budget', async () => {
    const fx = fixture({ user: null, repo: null })
    const init = { type: 'system', subtype: 'init', claude_code_version: '9.9.9', tools: ['Bash', 'mcp__x__y'], skills: ['fleet:fleet'], plugins: [{ name: 'fleet', source: 'fleet@market' }], mcp_servers: [], agents: [] }
    const result = { type: 'result', result: '**Tokens:** 14.2k / 200k (7%)\n| System prompt | 4.2k | 2.1% |\n| Skills | 376 | 0.2% |' }
    const run = (cmd, args) =>
      args[1] === '/context'
        ? { status: 0, stdout: `${JSON.stringify(init)}\n${JSON.stringify(result)}\n`, stderr: '' }
        : { status: 0, stdout: JSON.stringify({ usage: { input_tokens: 2, cache_creation_input_tokens: 15000, cache_read_input_tokens: 8000 }, total_cost_usd: 0.003 }), stderr: '' }
    const out = []
    const code = await main(['measure', 'base', '--real'], ctxFor(fx, { run, cwd: fx.cwd, out: (s) => out.push(s) }))
    assert.equal(code, 1, 'over the 19k base budget')
    assert.match(out[0], /^base: \/context 14\.2k · 1 skills, 1 plugins, 0 servers, 1 tools · real 23\.0k \(over the base budget 19\.0k\)/)
    const rows = readFileSync(join(fx.cwd, METRICS_FILE), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    assert.deepEqual(rows.map((r) => r.kind), ['composition', 'real'])
    assert.equal(rows[0].rows['System prompt'], 4200)
    assert.equal(rows[1].tokens, 23002)
  })

  it('measure --report reads the metrics log, runs no probe, and exits 1 on a flag', async () => {
    const fx = fixture({ user: null, repo: null })
    mkdirSync(join(fx.cwd, '.fleet', 'metrics'), { recursive: true })
    const rows = [
      { date: '2026-12-01', harness: 'claude', loadout: 'base', kind: 'real', tokens: 18000 },
      { date: '2026-12-02', harness: 'claude', loadout: 'base', kind: 'real', tokens: 19500 },
      { date: '2026-12-02', harness: 'claude', loadout: 'base', kind: 'passive', turn: 'first', tokens: 20000 },
    ]
    writeFileSync(join(fx.cwd, METRICS_FILE), rows.map((r) => JSON.stringify(r)).join('\n') + '\n')
    const out = []
    const run = () => assert.fail('report must not probe')
    const code = await main(['measure', '--report'], ctxFor(fx, { run, cwd: fx.cwd, out: (s) => out.push(s) }))
    assert.equal(code, 1)
    assert.equal(out[0], ['base · first turn: — → 20.0k · 1 session', 'base · real: 18.0k → 19.5k (+8.3%) · 2 runs ⚠ regression over 5%; over the base budget 19.0k'].join('\n'))
    out.length = 0
    assert.equal(await main(['measure', '--report', 'dev'], ctxFor(fx, { run, cwd: fx.cwd, out: (s) => out.push(s) })), 0)
    assert.equal(out[0], 'no real or passive rows yet')
  })

  it('parseProbe reads the init event and the /context rows', () => {
    const p = parseProbe('noise\n{"type":"system","subtype":"init","tools":["Read"],"skills":[],"plugins":[],"mcp_servers":[]}\n')
    assert.deepEqual(p.tools, ['Read'])
    assert.equal(parseProbe('nothing'), null)
  })

  it('doctor with an inventory lists unclassified names and names that match nothing', () => {
    const fx = fixture()
    mkdirSync(join(fx.cwd, '.fleet'), { recursive: true })
    writeFileSync(join(fx.cwd, '.fleet', 'x'), '')
    const d = doctorInventory(loadLayers(fx), INV)
    assert.ok(d.notes.some((n) => /unclassified skills.*loop/.test(n)))
    assert.ok(d.notes.some((n) => /unclassified plugins.*extras@market/.test(n)))
    assert.ok(!d.notes.some((n) => /unclassified plugins.*memory-plugin/.test(n)))
    assert.ok(d.warnings.some((w) => /plugin "security" is not installed/.test(w)))
  })
})
