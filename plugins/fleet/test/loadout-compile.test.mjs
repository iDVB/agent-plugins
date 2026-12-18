import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import { FORBIDDEN_FLAGS, FORBIDDEN_SETTINGS, catalogServerNames, compileClaude, compileEnvOnly, inventoryServer } from '../scripts/loadout-compile.mjs'
import { METRICS_FILE, parseProbe } from '../scripts/loadout-inventory.mjs'
import { expandEnv } from '../scripts/lib/expand-env.mjs'
import { doctorInventory, doctorMcp, main } from '../scripts/loadout.mjs'
import { loadLayers, resolveLoadout } from '../scripts/loadout-resolve.mjs'
import { REPO, USER, fixture } from './loadout-resolve.test.mjs'

const write = (file, value) => {
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, JSON.stringify(value))
}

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
const TMP = mkdtempSync(join(tmpdir(), 'compile-'))
const compileIn = (fx, session = {}, opts = {}) => {
  const r = resolveLoadout(loadLayers(fx), session)
  return compileClaude(r, INV, { mcpJson: { mcpServers: { 'docs-server': { type: 'http', url: 'https://docs.example.com/mcp' } } }, env: {}, ...opts })
}

describe('Claude compiler', () => {
  it('compiles the base to an off-list: plugins, skills, tools, only the repo\'s .mcp.json server (#394), no connectors', () => {
    const c = compileIn(fixture({ user: null, repo: null }), {}, { agentName: 'fe-test', coordinator: 'coord' })
    assert.deepEqual(c.errors, [])
    const s = c.settings
    assert.deepEqual(JSON.parse(c.args[1]), s)
    const { FLEET_LOADOUT_BY, FLEET_LOADOUT_SIG, ...launchEnv } = s.env
    assert.equal(FLEET_LOADOUT_BY, 'base')
    assert.match(FLEET_LOADOUT_SIG, /^[0-9a-f]{12}$/)
    assert.deepEqual(launchEnv, { FLEET_LOADOUT: 'base', FLEET_LOADOUT_HOOKS: 'role,trials', FLEET_AGENT_NAME: 'fe-test', FLEET_COORDINATOR: 'coord' })
    assert.deepEqual(c.mcpServers, ['docs-server'])
    assert.deepEqual(s.enabledPlugins, { 'memory-plugin@example': false, 'fleet@market': true, 'guard@market': true, 'extras@market': false })
    assert.deepEqual(s.skillOverrides, { whatnow: 'off', platform: 'off', 'code-review': 'off', simplify: 'off', 'workflow-authoring': 'off', loop: 'off' })
    assert.deepEqual(s.permissions.deny.sort(), ['CronCreate', 'Monitor', 'Workflow'].concat(['CronDelete', 'CronList', 'DesignSync', 'RemoteTrigger', 'ScheduleWakeup', 'PushNotification', 'NotebookEdit', 'EnterWorktree', 'ExitWorktree', 'Artifact', 'ArtifactComments', 'ArtifactData', 'ArtifactCheck', 'ReportFindings']).sort())
    assert.deepEqual(s.allowedMcpServers, [{ serverUrl: 'https://docs.example.com/mcp' }])
    assert.deepEqual(c.repoMcp, [{ name: 'docs-server', on: true, by: 'repo .mcp.json (on by default, #394)', catalog: null }])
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

  it('sends no limit for the guard: no FLEET_SPAWN, FLEET_ZONES or FLEET_MCP (#440)', () => {
    for (const session of [{ role: 'coordinator' }, { role: 'worker' }, { loadout: 'dev+browser' }]) {
      const env = compileIn(fixture(), session).settings.env
      for (const k of ['FLEET_SPAWN', 'FLEET_ZONES', 'FLEET_MCP']) assert.ok(!(k in env), k)
    }
  })

  it('lists the MCP server names a loadout loads, for doctor (#258)', () => {
    const dev = compileIn(fixture(), { role: 'worker' })
    // a match entry by its catalog name, an .mcp.json entry by its key there
    assert.deepEqual(dev.mcpServers, ['docs-server', 'memory'])
    const comms = compileIn(fixture({ repo: { define: { comms: { add: { mcp: ['mail'] } } } } }), { loadout: 'comms+browser' })
    // a connector by its claude.ai tool name; the browser add-on by its server
    for (const n of ['claude-in-chrome', 'claude_ai_mail']) assert.ok(comms.mcpServers.includes(n), comms.mcpServers.join(','))
    const named = { catalog: { mcp: { drive: { match: { serverUrl: 'https://drive.example.com/*' }, connector: true, server: 'claude.ai Google Drive' } } }, define: { d: { add: { mcp: ['drive'] } } } }
    assert.equal(compileIn(fixture({ repo: named }), { loadout: 'd' }).mcpServers[0], 'claude_ai_Google_Drive')
  })

  it('lists the Artifact tools as the claude-artifacts server, only when the loadout keeps them (#436)', () => {
    const art = { define: { art: { add: { tools: ['Artifact', 'ArtifactComments', 'ArtifactData'] } } } }
    const on = compileIn(fixture({ repo: art }), { loadout: 'art' }).mcpServers
    assert.ok(on.includes('claude-artifacts'), on.join(','))
    const off = compileIn(fixture(), { role: 'worker' }).mcpServers
    assert.ok(!off.includes('claude-artifacts'), off.join(','))
  })

  it("lists a plugin's own servers as plugin_<plugin>_<server> (#258)", () => {
    const dir = join(TMP, 'plug-mem')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, '.mcp.json'), JSON.stringify({ mcpServers: { mem: { type: 'http', url: 'https://m.example.com/mcp' } } }))
    const inv = { ...INV, installed: [{ name: 'memory-plugin', id: 'memory-plugin@example', path: dir }] }
    const c = compileClaude(resolveLoadout(loadLayers(fixture()), { role: 'worker' }), inv, { mcpJson: { mcpServers: { 'docs-server': { type: 'http', url: 'https://docs.example.com/mcp' } } }, env: {} })
    assert.ok(c.mcpServers.includes('plugin_memory-plugin_mem'), c.mcpServers.join(','))
  })

  it('expands shell-style defaults in a plugin server URL: ${VAR:-d} and ${VAR-d} (#360)', () => {
    const allowed = (url, env) => {
      const dir = mkdtempSync(join(TMP, 'plug-def-'))
      writeFileSync(join(dir, '.mcp.json'), JSON.stringify({ mcpServers: { mem: { type: 'http', url } } }))
      const inv = { ...INV, installed: [{ name: 'memory-plugin', id: 'memory-plugin@example', path: dir }] }
      const c = compileClaude(resolveLoadout(loadLayers(fixture()), { role: 'worker' }), inv, { mcpJson: null, env })
      assert.ok(c.mcpServers.includes('plugin_memory-plugin_mem'), c.mcpServers.join(','))
      return { urls: c.settings.allowedMcpServers.map((a) => a.serverUrl), warnings: c.warnings }
    }
    // unset: the default
    assert.ok(allowed('${MEM_URL:-https://d.example.com/mcp}', {}).urls.includes('https://d.example.com/mcp'))
    assert.ok(allowed('${MEM_URL-https://d.example.com/mcp}', {}).urls.includes('https://d.example.com/mcp'))
    // set: the value
    assert.ok(allowed('${MEM_URL:-https://d.example.com/mcp}', { MEM_URL: 'https://v.example.com/mcp' }).urls.includes('https://v.example.com/mcp'))
    assert.ok(allowed('${MEM_URL-https://d.example.com/mcp}', { MEM_URL: 'https://v.example.com/mcp' }).urls.includes('https://v.example.com/mcp'))
    // set but empty: `:-` takes the default, `-` keeps the empty value (as the shell does)
    assert.ok(allowed('${MEM_URL:-https://d.example.com/mcp}', { MEM_URL: '' }).urls.includes('https://d.example.com/mcp'))
    assert.ok(allowed('https://h.example.com${MEM_PATH-/mcp}', { MEM_PATH: '' }).urls.includes('https://h.example.com'))
    // no default and unset: blocked, naming the variable
    const blocked = allowed('${MEM_URL}', {})
    assert.ok(!blocked.urls.some((u) => u?.includes('MEM_URL')))
    assert.ok(blocked.warnings.includes('mcp plugin:memory-plugin:mem: unset variable MEM_URL (no default); it stays blocked'), blocked.warnings.join('\n'))
  })

  it('expandEnv follows the shell for plain, :- and - references', () => {
    assert.equal(expandEnv('${A}/${B:-b}/${C-c}', { A: 'a' }), 'a/b/c')
    assert.equal(expandEnv('${A}/${B:-b}/${C-c}', { A: '', B: '', C: '' }), '/b/')
    assert.equal(expandEnv('${A}', {}), '${A}')
    assert.equal(expandEnv('${A:-}', {}), '')
  })

  it('doctor reports a plugin server the allow-list leaves blocked, and why (#360)', () => {
    const dir = join(TMP, 'plug-doctor')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, '.mcp.json'), JSON.stringify({ mcpServers: { mem: { type: 'http', url: '${MEM_URL}' }, ok: { type: 'http', url: '${MEM_URL:-https://d.example.com/mcp}' } } }))
    const inv = { ...INV, installed: [{ name: 'memory-plugin', id: 'memory-plugin@example', path: dir }] }
    const loaded = loadLayers(fixture())
    const d = doctorMcp(loaded, inv, { mcpJson: null, env: {} })
    const w = d.warnings.filter((x) => x.startsWith('mcp plugin:'))
    assert.equal(w.length, 1, d.warnings.join('\n'))
    assert.match(w[0], /^mcp plugin:memory-plugin:mem \(.+\): blocked, unset variable MEM_URL \(no default\); sessions launched with a loadout won't start it/)
    assert.deepEqual(doctorMcp(loaded, inv, { mcpJson: null, env: { MEM_URL: 'https://v.example.com/mcp' } }).warnings.filter((x) => x.startsWith('mcp plugin:')), [])
  })

  it('env-only launches (Codex, agy) carry no guard limit either (#440)', () => {
    const r = resolveLoadout(loadLayers(fixture()), {})
    for (const k of ['FLEET_MCP', 'FLEET_ZONES', 'FLEET_SPAWN']) assert.ok(!(k in compileEnvOnly(r, 'agy').env), k)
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
    // not installed for this folder: never switched on, so the launch can't plant an install (#313)
    assert.equal(c.settings.enabledPlugins['claude-security@claude-plugins-official'], undefined)
    assert.ok(c.warnings.some((w) => /claude-security@claude-plugins-official is not installed for this folder; left off/.test(w)))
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
    assert.ok(c.settings.allowedMcpServers.some((e) => e.serverUrl === 'https://hub.example.com/dev'), JSON.stringify(c.settings.allowedMcpServers))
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

describe('repo .mcp.json servers are on unless a never or a trim names them (#394)', () => {
  const mcpJson = { mcpServers: { 'docs-server': { type: 'http', url: 'https://docs.example.com/mcp' }, other: { command: 'node', args: ['x.mjs'] } } }
  const compileWith = (repo, session = {}) => compileIn(fixture({ user: null, repo }), session, { mcpJson })

  it('on in every loadout by default, an http one by URL and a stdio one by command', () => {
    const c = compileWith(null)
    assert.deepEqual(c.settings.allowedMcpServers, [{ serverUrl: 'https://docs.example.com/mcp' }, { serverCommand: ['node', 'x.mjs'] }])
    assert.deepEqual(c.mcpServers, ['docs-server', 'other'])
  })

  it("the repo's never keeps one off, by its .mcp.json name or the catalog name pointing at it", () => {
    let c = compileWith({ never: { mcp: ['other'] } })
    assert.deepEqual(c.settings.allowedMcpServers, [{ serverUrl: 'https://docs.example.com/mcp' }])
    assert.deepEqual(c.repoMcp.find((m) => m.name === 'other'), { name: 'other', on: false, by: 'never (repo)', catalog: null })
    c = compileWith({ catalog: { mcp: { 'cf-docs': { mcpJson: 'docs-server' } } }, never: { mcp: ['cf-docs'] } })
    assert.deepEqual(c.settings.allowedMcpServers, [{ serverCommand: ['node', 'x.mjs'] }])
    assert.equal(c.repoMcp.find((m) => m.name === 'docs-server').catalog, 'cf-docs')
  })

  it('a trim by name keeps it off in that loadout; a wildcard trim does not touch repo servers', () => {
    const repo = { catalog: { mcp: { 'cf-docs': { mcpJson: 'docs-server' } } }, define: { lean: { trim: { mcp: ['cf-docs'] } }, wide: { trim: { mcp: ['*'] } } } }
    assert.deepEqual(compileWith(repo, { loadout: 'lean' }).settings.allowedMcpServers, [{ serverCommand: ['node', 'x.mjs'] }])
    assert.equal(compileWith(repo, { loadout: 'wide' }).settings.allowedMcpServers.length, 2)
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

  it('exec refuses a launch with no inventory (failed probe); compile only warns (#357)', async () => {
    const errs = []
    const fail = () => {
      throw new Error('inventory probe failed twice (exit 1): boom')
    }
    const ctx = ctxFor(fixture(), { inventory: fail, spawn: () => assert.fail('must not start on a partial loadout'), err: (s) => errs.push(s) })
    assert.equal(await main(['exec', 'base', '--', 'claude'], ctx), 1)
    assert.ok(errs.some((e) => /^loadout: error: inventory probe failed twice.*not launching on a partial loadout/.test(e)), errs.join('\n'))
    const cerrs = []
    const out = []
    assert.equal(await main(['compile', 'base'], ctxFor(fixture(), { inventory: fail, out: (s) => out.push(s), err: (s) => cerrs.push(s) })), 0)
    assert.ok(cerrs.some((e) => /compiled without an inventory/.test(e)), cerrs.join('\n'))
  })

  it("a plugin's install-record folder wins over a cached probe's; a missing folder is named (#357)", () => {
    const fresh = join(TMP, 'plug-fresh')
    mkdirSync(fresh, { recursive: true })
    writeFileSync(join(fresh, '.mcp.json'), JSON.stringify({ mcpServers: { mem: { type: 'http', url: 'https://new.example.com/mcp' } } }))
    const r = resolveLoadout(loadLayers(fixture()), { role: 'worker' })
    const inv = { ...INV, plugins: [...INV.plugins, { name: 'memory-plugin', id: 'memory-plugin@example', path: join(TMP, 'plug-old-gone') }], installed: [{ name: 'memory-plugin', id: 'memory-plugin@example', path: fresh }] }
    const c = compileClaude(r, inv, { mcpJson: null, env: {} })
    assert.ok(c.settings.allowedMcpServers.some((a) => a.serverUrl === 'https://new.example.com/mcp'), JSON.stringify(c.settings.allowedMcpServers))
    const gone = compileClaude(r, { ...inv, installed: [{ name: 'memory-plugin', id: 'memory-plugin@example', path: join(TMP, 'plug-half') }] }, { mcpJson: null, env: {} })
    assert.ok(gone.warnings.some((w) => /plugin memory-plugin@example: its install folder .*plug-half is missing/.test(w)), gone.warnings.join('\n'))
    // doctor says when the cached probe predates the install records
    assert.ok(doctorInventory(loadLayers(fixture()), { ...INV, stale: 'the plugin install records changed since the probe' }).warnings.some((w) => /^inventory: the plugin install records changed/.test(w)))
  })

  it('an account entry\'s extraSettings merge under the loadout\'s one --settings value (#292)', async () => {
    const fx = fixture({ user: { accounts: { '~/.claude-work': { extraSettings: '~/.claude-work/extra.json' } } } })
    const extra = { model: 'work-model', env: { WORK_REGION: 'eu', FLEET_LOADOUT: 'nope' }, permissions: { deny: ['Bash(rm:*)'], allow: ['Read'] }, allowedMcpServers: [{ serverName: 'x' }], disableAllHooks: true }
    write(join(fx.home, '.claude-work', 'extra.json'), extra)
    const calls = []
    const errs = []
    const ctx = ctxFor(fx, { env: { CLAUDE_CONFIG_DIR: join(fx.home, '.claude-work') }, spawn: (...a) => (calls.push(a), 0), err: (s) => errs.push(s) })
    assert.equal(await main(['exec', 'base', '--', 'claude', 'hi'], ctx), 0)
    const [, args] = calls[0]
    assert.equal(args.filter((a) => a === '--settings').length, 1)
    const s = JSON.parse(args[1])
    assert.equal(s.model, 'work-model')
    assert.equal(s.env.WORK_REGION, 'eu')
    assert.equal(s.env.FLEET_LOADOUT, 'base', 'the loadout wins')
    assert.ok(s.permissions.deny.includes('Bash(rm:*)'))
    assert.deepEqual(s.permissions.allow, ['Read'])
    assert.notDeepEqual(s.allowedMcpServers, extra.allowedMcpServers)
    assert.equal('disableAllHooks' in s, false)
    assert.ok(errs.some((e) => /"disableAllHooks" dropped/.test(e)))
  })

  it('a tool the loadout turns on beats an extraSettings deny of that name; other denies stay (#493)', async () => {
    const fx = fixture({ user: { accounts: { '~/.claude-work': { extraSettings: '~/.claude-work/extra.json' } } } })
    write(join(fx.home, '.claude-work', 'extra.json'), { permissions: { deny: ['Artifact', 'ArtifactComments', 'ArtifactData', 'ArtifactCheck', 'Bash(rm:*)'] } })
    const run = async (name) => {
      const calls = []
      const errs = []
      const ctx = ctxFor(fx, { env: { CLAUDE_CONFIG_DIR: join(fx.home, '.claude-work') }, spawn: (...a) => (calls.push(a), 0), err: (s) => errs.push(s) })
      assert.equal(await main(['exec', name, '--', 'claude'], ctx), 0)
      return { deny: JSON.parse(calls[0][1][1]).permissions.deny, errs }
    }
    const on = await run('base+artifact')
    for (const t of ['Artifact', 'ArtifactComments', 'ArtifactData', 'ArtifactCheck']) assert.ok(!on.deny.includes(t), `${t} stays on: ${on.deny}`)
    assert.ok(on.deny.includes('Bash(rm:*)'))
    assert.ok(on.errs.some((e) => /extra\.json: the loadout turns on Artifact, ArtifactComments, ArtifactData, ArtifactCheck; dropped/.test(e)), on.errs.join('\n'))
    const off = await run('base')
    for (const t of ['Artifact', 'ArtifactCheck', 'Bash(rm:*)']) assert.ok(off.deny.includes(t))
    assert.ok(!off.errs.some((e) => /the loadout turns on/.test(e)))
  })

  it('a missing extraSettings file stops the launch; no entry means no merge (#292)', async () => {
    const fx = fixture({ user: { accounts: { '~/.claude-work': { extraSettings: '~/.claude-work/extra.json' } } } })
    const errs = []
    const ctx = ctxFor(fx, { env: { CLAUDE_CONFIG_DIR: join(fx.home, '.claude-work') }, spawn: () => assert.fail('must not start'), err: (s) => errs.push(s) })
    assert.equal(await main(['exec', 'base', '--', 'claude'], ctx), 1)
    assert.ok(errs.some((e) => /extra\.json \(extraSettings\): missing/.test(e)))
    const out = []
    assert.equal(await main(['compile', 'base', '--format', 'settings'], ctxFor(fx, { out: (s) => out.push(s) })), 0)
    assert.equal(JSON.parse(out[0]).model, undefined)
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

  it('switches account-synced plugins like installed ones and leaves built-ins alone (#311)', () => {
    const inv = { ...INV, plugins: [...INV.plugins, { name: 'notes', id: 'notes@synced', path: null }] }
    const fx = fixture({ user: null, repo: null })
    const base = compileClaude(resolveLoadout(loadLayers(fx), {}), inv, { env: {} }).settings.enabledPlugins
    assert.equal(base['notes@synced'], false)
    assert.ok(!('cc-plugin-x@builtin' in base))
    const add = compileClaude(resolveLoadout(loadLayers(fx), { add: ['plugins:notes'] }), inv, { env: {} }).settings.enabledPlugins
    assert.equal(add['notes@synced'], true)
  })

  it('never switches on a plugin installed only for other folders; one installed here or at user scope is fine (#313)', () => {
    const fx = fixture({ user: null, repo: null })
    const inv = { ...INV, installed: [...INV.installed, { name: 'elsewhere', id: 'elsewhere@m', path: '/x', here: false }, { name: 'mine', id: 'mine@m', path: '/y', here: true }] }
    const c = compileClaude(resolveLoadout(loadLayers(fx), { add: ['plugins:elsewhere', 'plugins:mine'] }), inv, { env: {} })
    assert.equal(c.settings.enabledPlugins['elsewhere@m'], false)
    assert.equal(c.settings.enabledPlugins['mine@m'], true)
    assert.ok(c.warnings.some((w) => /elsewhere@m is not installed for this folder/.test(w)))
    const star = compileClaude(resolveLoadout(loadLayers(fx), { add: ['plugins:*'] }), inv, { env: {} }).settings.enabledPlugins
    assert.equal(star['elsewhere@m'], false)
    assert.equal(star['mine@m'], true)
  })

  it('passes true only for a plugin the folder settings do not already enable; false entries stay (#313)', () => {
    const fx = fixture({ user: null, repo: null })
    const r = resolveLoadout(loadLayers(fx), { add: ['plugins:memory-plugin'] })
    const full = compileClaude(r, INV, { env: {} }).settings.enabledPlugins
    assert.equal(full['fleet@market'], true)
    // fleet already on here, extras already on here but off in the loadout, memory-plugin set off by a folder file
    const enabledHere = { 'fleet@market': true, 'extras@market': true, 'memory-plugin@example': false }
    const c = compileClaude(resolveLoadout(loadLayers(fx), { add: ['plugins:memory-plugin'] }), { ...INV, enabledHere }, { env: {} })
    assert.deepEqual(c.settings.enabledPlugins, { 'memory-plugin@example': true, 'guard@market': true, 'extras@market': false })
    assert.ok(!('fleet@market' in c.settings.enabledPlugins))
    // the args carry the same narrowed value; the env and the plugin-skill deny still see fleet as on
    assert.deepEqual(JSON.parse(c.args[1]).enabledPlugins, c.settings.enabledPlugins)
  })

  it('a plugin skill named off still compiles to a deny when its plugin is on only through folder settings (#313)', () => {
    const fx = fixture({ user: null, repo: null, tree: { trim: { skills: ['fleet:board'] } } })
    const c = compileClaude(resolveLoadout(loadLayers(fx), {}), { ...INV, skills: [...INV.skills, 'fleet:board'], enabledHere: { 'fleet@market': true } }, { env: {} })
    assert.ok(!('fleet@market' in c.settings.enabledPlugins))
    assert.ok(c.settings.permissions.deny.includes('Skill(fleet:board)'), JSON.stringify(c.settings.permissions))
  })

  it("a user-layer skill this tree lacks is no launch warning; a tree or loadout name still warns (#312)", async () => {
    const user = { ...USER, always: { add: { skills: ['whatnow', 'gone-skill'] } } }
    const fx = fixture({ user, tree: { add: { skills: ['typo-skill'] } } })
    const c = compileIn(fx)
    assert.ok(!c.warnings.some((w) => /gone-skill/.test(w)), c.warnings.join('\n'))
    assert.ok(c.warnings.some((w) => /skill "typo-skill" matches no skill on this path/.test(w)))
    const d = doctorInventory(loadLayers(fx), INV)
    assert.ok(!d.warnings.some((w) => /gone-skill/.test(w)), d.warnings.join('\n'))
    assert.ok(d.warnings.some((w) => /skill "typo-skill" matches no skill/.test(w)))
    assert.ok(d.notes.includes('not in this tree (user layer, no warning): gone-skill'), d.notes.join('\n'))
    assert.ok(!d.notes.some((n) => /unclassified skills.*whatnow/.test(n)))
    const out = []
    await main(['show', '--why'], { ...fx, showInventory: () => INV, out: (s) => out.push(s), err: () => {} })
    assert.match(out.join('\n'), /^not in this tree \(user layer, no warning\): gone-skill$/m)
  })

  it('a connector catalog entry matched by URL (Slack) is not listed as unclassified', () => {
    const user = { ...USER, catalog: { mcp: { slack: { match: { serverUrl: 'https://mcp.slack.com/mcp' }, connector: true } } } }
    const inv = { ...INV, mcp: [...INV.mcp, { name: 'claude.ai Slack', source: 'claudeai', status: 'connected' }, { name: 'claude.ai Other', source: 'claudeai', status: 'connected' }] }
    const d = doctorInventory(loadLayers(fixture({ user })), inv)
    const line = d.notes.find((n) => n.startsWith('unclassified servers')) ?? ''
    assert.ok(!line.includes('claude.ai Slack'), line)
    assert.ok(line.includes('claude.ai Other'), line)
  })

  it('doctor names built-ins as always on and tags synced plugins (#311)', () => {
    const inv = { ...INV, plugins: [...INV.plugins, { name: 'notes', id: 'notes@synced', path: null }] }
    const d = doctorInventory(loadLayers(fixture()), inv)
    assert.ok(d.notes.includes('always on (built-in, no loadout switches them): cc-plugin-x@builtin'), d.notes.join('\n'))
    assert.ok(d.notes.some((n) => /unclassified plugins.*notes@synced \(account-synced\)/.test(n)), d.notes.join('\n'))
    assert.ok(!d.notes.some((n) => /unclassified plugins.*cc-plugin-x/.test(n)))
  })

  it('show --why lists the built-ins from the cached inventory, and plain show does not (#311)', async () => {
    const fx = fixture()
    const run = async (argv) => {
      const out = []
      await main(argv, { ...fx, showInventory: () => INV, out: (s) => out.push(s), err: () => {} })
      return out.join('\n')
    }
    assert.match(await run(['show', '--why']), /^always on \(built-in, no loadout switches them\): cc-plugin-x@builtin$/m)
    assert.doesNotMatch(await run(['show']), /always on/)
  })

  it("doctor prints each loadout's MCP servers and flags a match entry no inventory server matches (#258)", () => {
    const repo = { ...REPO, catalog: { mcp: { ...REPO.catalog.mcp, drive: { match: { serverUrl: 'https://drive.example.com/*' }, connector: true }, named: { match: { serverUrl: 'https://n.example.com/*' }, server: 'Named Server' } } }, define: { ...REPO.define, d: { add: { mcp: ['drive', 'named'] } } } }
    const inv = { ...INV, mcp: [...INV.mcp, { name: 'claude.ai Google Drive', source: 'claudeai', status: 'disabled' }, { name: 'memory', source: 'user', status: 'connected' }, { name: 'Named Server', source: 'user', status: 'connected' }] }
    const mcpJson = { mcpServers: { 'docs-server': { type: 'http', url: 'https://docs.example.com/mcp' } } }
    const d = doctorMcp(loadLayers(fixture({ repo })), inv, { mcpJson })
    assert.ok(d.notes.includes('mcp dev: docs-server, memory'), d.notes.join('\n'))
    assert.ok(d.notes.includes('mcp d: Named_Server, claude_ai_drive, docs-server, memory'), d.notes.join('\n'))
    assert.equal(d.warnings.length, 1, d.warnings.join('\n'))
    assert.match(d.warnings[0], /^mcp "drive" \(d\): no server on this path matches it \(guessed: claude_ai_drive\); set "server".*no loadout lists: claude\.ai Google Drive\)$/)
    assert.ok(doctorInventory(loadLayers(fixture({ repo })), inv, { mcpJson }).warnings.some((w) => /mcp "drive"/.test(w)))
    // naming the real server clears it
    repo.catalog.mcp.drive.server = 'claude.ai Google Drive'
    assert.deepEqual(doctorMcp(loadLayers(fixture({ repo })), inv, { mcpJson }).warnings, [])
  })

  it("the server list takes a match entry's real inventory name, then server, then the key (#258)", () => {
    const inv = { ...INV, mcp: [...INV.mcp, { name: 'claude.ai Peloton', source: 'claudeai', status: 'disabled' }, { name: 'claude.ai Google Calendar', source: 'claudeai', status: 'disabled' }, { name: 'Local Notes', source: 'user', status: 'connected' }, { name: 'plugin:x:peloton', source: 'plugin', status: 'connected' }] }
    const conn = (u, extra = {}) => ({ match: { serverUrl: `https://${u}.example.com/*` }, connector: true, ...extra })
    const mcp = {
      peloton: conn('p'), // the key, any case → claude.ai Peloton
      'google-calendar': conn('c'), // punctuation ignored
      notes: { match: { serverUrl: 'https://n.example.com/*', name: 'Local Notes' } }, // match.name exactly
      wiki: conn('w', { server: 'claude.ai Team Wiki' }), // not on this path: server
      ghost: conn('g'), // nothing: the key
    }
    assert.equal(inventoryServer('peloton', mcp.peloton, inv), 'claude.ai Peloton')
    assert.equal(inventoryServer('notes', { match: {} }, inv), null)
    const repo = { ...REPO, catalog: { mcp }, define: { all: { add: { mcp: Object.keys(mcp) } } } }
    const c = compileClaude(resolveLoadout(loadLayers(fixture({ repo })), { loadout: 'all' }), inv, { env: {} })
    assert.deepEqual(c.mcpServers.filter((n) => n !== 'memory'), ['Local_Notes', 'claude_ai_Google_Calendar', 'claude_ai_Peloton', 'claude_ai_Team_Wiki', 'claude_ai_ghost'])
    // without an inventory the key (or server) stands
    assert.deepEqual(catalogServerNames('peloton', mcp.peloton, null), ['claude_ai_peloton'])
  })
})
