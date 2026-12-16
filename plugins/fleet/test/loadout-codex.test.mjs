import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import {
  codexState,
  configuredServers,
  compileCodexLaunch,
  overrideArgs,
  ownedCodexFlags,
  parseCodexMcp,
  parseCodexPlugins,
  parseCodexSkills,
  profileToml,
} from '../scripts/loadout-codex.mjs'
import { withoutTree } from '../scripts/loadout-compile.mjs'
import { main } from '../scripts/loadout.mjs'
import { loadLayers, resolveLoadout } from '../scripts/loadout-resolve.mjs'
import { fixture } from './loadout-resolve.test.mjs'

/** What `codexInventory` would return: config.toml plugins, the prompt's skill listing, `mcp list --json`. */
const INV = {
  version: '0.177.3',
  plugins: [
    { id: 'fleet@market', name: 'fleet', enabled: true },
    { id: 'guard@market', name: 'guard', enabled: true },
    { id: 'extras@market', name: 'extras', enabled: true },
    { id: 'memory-plugin@example', name: 'memory-plugin', enabled: false },
    { id: 'docs@vendor', name: 'docs', enabled: true },
  ],
  skills: ['whatnow', 'platform', 'code-review', 'simplify', 'loop', 'fleet:board', 'fleet:park', 'guard:doppler', 'extras:talk', 'docs:docs'],
  mcp: [
    { name: 'docs-server', enabled: true, command: ['docs-mcp'] },
    { name: 'memory', enabled: true, url: 'https://memory.example.com/mcp' },
    { name: 'node_repl', enabled: true, command: ['node_repl'] },
  ],
}
const resolveIn = (fx, session = {}) => resolveLoadout(loadLayers(fx), session)
const onKeys = (o) => Object.keys(o).filter((k) => o[k] === true || o[k]?.enabled === true).sort()
const tempHome = () => mkdtempSync(join(tmpdir(), 'codex-home-'))

describe('Codex inventory parsers', () => {
  it('reads plugin tables from config.toml (enabled defaults to true)', () => {
    const toml = ['model = "x"', '[plugins."fleet@idvb"]', 'enabled = true', '', '[plugins."pdf@openai"]', 'enabled = false', '[plugins."bare@m"]', '[mcp_servers.node_repl]', 'enabled = false'].join('\n')
    assert.deepEqual(parseCodexPlugins(toml), [
      { id: 'fleet@idvb', name: 'fleet', enabled: true },
      { id: 'pdf@openai', name: 'pdf', enabled: false },
      { id: 'bare@m', name: 'bare', enabled: true },
    ])
  })

  it('reads skill names from the prompt-input JSON, once per name (duplicates collapse)', () => {
    const text = '### Available skills\n- fleet:board: The board. (file: r3/board/SKILL.md)\n- wrangler: Cloudflare CLI (v2). (file: r0/wrangler/SKILL.md)\n- fleet:board: The board. (file: r7/board/SKILL.md)\nNot a skill: - x'
    const stdout = JSON.stringify([{ type: 'message', content: [{ type: 'input_text', text }] }])
    assert.deepEqual(parseCodexSkills(stdout), ['fleet:board', 'wrangler'])
  })

  it('keeps only name, enabled, url and command from `mcp list --json` (never env)', () => {
    const out = parseCodexMcp(JSON.stringify([{ name: 'a', enabled: false, transport: { type: 'stdio', command: 'x', args: ['-y'], env: { TOKEN: 'v' } } }, { name: 'b', transport: { type: 'streamable_http', url: 'https://b/mcp' } }]))
    assert.deepEqual(out, [{ name: 'a', enabled: false, command: ['x', '-y'] }, { name: 'b', enabled: true, url: 'https://b/mcp' }])
    assert.ok(!JSON.stringify(out).includes('TOKEN'))
    assert.deepEqual(parseCodexMcp('not json'), [])
  })
})

describe('Codex compiler', () => {
  it('base: only the floor plugins (and user always); their skills follow them; no servers', () => {
    const st = codexState(resolveIn(fixture(), { loadout: 'base' }), INV, { env: {} })
    assert.deepEqual(onKeys(st.plugins), ['fleet@market', 'guard@market', 'memory-plugin@example'])
    assert.deepEqual(onKeys(st.skills), ['fleet:board', 'fleet:park', 'guard:doppler', 'whatnow'])
    assert.deepEqual(onKeys(st.mcp), ['memory'])
  })

  it('dev: added skills on, catalog servers matched by .mcp.json name and URL glob, the rest off', () => {
    const st = codexState(resolveIn(fixture(), { loadout: 'dev' }), INV, { env: {} })
    assert.deepEqual(onKeys(st.skills), ['code-review', 'fleet:board', 'fleet:park', 'guard:doppler', 'platform', 'simplify', 'whatnow'])
    assert.equal(st.skills.loop, false)
    assert.equal(st.skills['extras:talk'], false)
    assert.deepEqual(st.mcp, { 'docs-server': { enabled: true }, memory: { enabled: true }, node_repl: { enabled: false } })
  })

  it('a single plugin skill can be trimmed (Codex can; Claude Code cannot)', () => {
    const st = codexState(resolveIn(fixture(), { loadout: 'dev', trim: ['skills:fleet:park'] }), INV, { env: {} })
    assert.equal(st.skills['fleet:park'], false)
    assert.equal(st.skills['fleet:board'], true)
  })

  it('warns about a plugin Codex has not installed and a server it cannot match', () => {
    const fx = fixture({ repo: { define: { x: { add: { plugins: ['nope@m'], mcp: ['ghost'] } } }, catalog: { mcp: { ghost: { match: { serverUrl: 'https://ghost/*' } } } } } })
    const st = codexState(resolveIn(fx, { loadout: 'x' }), INV, { env: {} })
    assert.ok(st.warnings.some((w) => /"nope@m" is not in Codex's config.toml/.test(w)))
    assert.ok(st.warnings.some((w) => /"ghost" matches no Codex server/.test(w)))
  })

  it('the profile file is deterministic, TOML tables only, never the ignored dotted plugin form', () => {
    const st = codexState(resolveIn(fixture(), { loadout: 'dev' }), INV, { env: {} })
    const a = profileToml('dev', st)
    assert.equal(a, profileToml('dev', JSON.parse(JSON.stringify(st))))
    assert.match(a, /^\[plugins\."extras@market"\]\nenabled = false$/m)
    assert.match(a, /^\[\[skills\.config\]\]\nname = "loop"\nenabled = false$/m)
    assert.match(a, /^\[mcp_servers\.node_repl\]\nenabled = false$/m)
    assert.ok(!/name = "platform"/.test(a), 'skills left on are not listed')
    assert.ok(!/plugins\.".*"\.enabled/.test(a))
  })

  it('-c overrides use the inline-table forms Codex merges; on a profile only the difference', () => {
    const prof = codexState(resolveIn(fixture(), { loadout: 'dev' }), INV, { env: {} })
    const full = codexState(resolveIn(fixture(), { loadout: 'dev', add: ['skills:loop', 'plugins:extras'], trim: ['mcp:cf-docs'] }), INV, { env: {} })
    assert.deepEqual(overrideArgs(full, prof), ['-c', 'plugins={"extras@market"={enabled=true}}', '-c', 'skills.config=[{name="extras:talk",enabled=true},{name="loop",enabled=true}]', '-c', 'mcp_servers={docs-server={enabled=false}}'])
    assert.deepEqual(overrideArgs(prof, prof), [])
    const all = overrideArgs(prof)
    assert.equal(all[1].match(/enabled=/g).length, INV.plugins.length)
    assert.ok(!all[3].includes('enabled=true'), 'without a profile only the skills to switch off')
  })

  it('a portal bundle becomes a server with its URL', () => {
    const fx = fixture({ repo: { portal: { url: 'https://hub.example.com/' }, catalog: { mcp: { dev: { bundle: 'dev' } } }, define: { w: { add: { mcp: ['dev'] } } } } })
    const st = codexState(resolveIn(fx, { loadout: 'w' }), INV, { env: {} })
    assert.deepEqual(st.mcp.dev, { enabled: true, url: 'https://hub.example.com/dev' })
    assert.match(profileToml('w', st), /\[mcp_servers\.dev\]\nurl = "https:\/\/hub\.example\.com\/dev"\nenabled = true/)
  })

  it('launch: a current profile is used; a missing or edited one falls back to -c with a warning', () => {
    const fx = fixture()
    const loaded = loadLayers(fx)
    const r = resolveLoadout(loaded, { loadout: 'dev' })
    const rp = resolveLoadout(withoutTree(loaded), { loadout: 'dev' })
    const home = tempHome()
    let c = compileCodexLaunch(r, rp, INV, { home, env: {} })
    assert.equal(c.profile, null)
    assert.ok(c.warnings.some((w) => /fleet-dev is missing/.test(w)))
    assert.ok(c.args.length > 0 && !c.args.includes('--profile'))
    writeFileSync(join(home, 'fleet-dev.config.toml'), profileToml('dev', codexState(rp, INV, { env: {} })))
    c = compileCodexLaunch(r, rp, INV, { home, env: {} })
    assert.deepEqual(c.args, ['--profile', 'fleet-dev'])
    writeFileSync(join(home, 'fleet-dev.config.toml'), '# edited\n')
    c = compileCodexLaunch(r, rp, INV, { home, env: {} })
    assert.ok(c.warnings.some((w) => /out of date/.test(w)))
  })

  it('refuses caller flags that would override the loadout', () => {
    assert.deepEqual(ownedCodexFlags(['--profile', 'x', '-c', 'model="o"', '-c', 'plugins={}', '--config=mcp_servers.a.enabled=true', 'exec', 'hi']), ['--profile', '-c plugins={}', '--config=mcp_servers.a.enabled=true'])
    assert.deepEqual(ownedCodexFlags(['-c', 'model_reasoning_effort="high"', 'resume']), [])
  })
})

describe('loadout sync codex / exec -- codex', () => {
  const run = async (fx, argv, extra = {}) => {
    const out = []
    const err = []
    const code = await main(argv, { ...fx, codexInventory: () => INV, out: (s) => out.push(s), err: (s) => err.push(s), ...extra })
    return { code, out: out.join('\n'), err: err.join('\n') }
  }

  it('prints every file and its content first, writes nothing without --write', async () => {
    const fx = fixture()
    const home = tempHome()
    const r = await run(fx, ['sync', 'codex'], { codexHome: home })
    assert.equal(r.code, 0)
    for (const n of ['base', 'dev', 'big', 'coordinator', 'finance']) assert.ok(r.out.includes(join(home, `fleet-${n}.config.toml`)), n)
    assert.match(r.out, /\| \[\[skills\.config\]\]/)
    assert.match(r.out, /nothing written: run `loadout sync codex --write`/)
    assert.deepEqual(readdirSync(home), [])
  })

  it('--write writes the files; a second run has nothing to write; orphans are named, not touched', async () => {
    const fx = fixture()
    const home = tempHome()
    writeFileSync(join(home, 'fleet-gone.config.toml'), 'x')
    writeFileSync(join(home, 'config.toml'), 'model = "m"\n')
    const w = await run(fx, ['sync', 'codex', '--write'], { codexHome: home })
    assert.equal(w.code, 0)
    assert.match(w.out, /wrote \d+ file\(s\)/)
    assert.match(w.out, /fleet-gone\.config\.toml: no loadout "gone" here; left alone/)
    const dev = readFileSync(join(home, 'fleet-dev.config.toml'), 'utf8')
    assert.match(dev, /^# fleet loadout "dev" for Codex/)
    assert.equal(readFileSync(join(home, 'fleet-gone.config.toml'), 'utf8'), 'x')
    assert.equal(readFileSync(join(home, 'config.toml'), 'utf8'), 'model = "m"\n')
    const again = await run(fx, ['sync', 'codex'], { codexHome: home })
    assert.match(again.out, /nothing to write/)
    assert.doesNotMatch(again.out, /\| /)
  })

  it('one loadout by name; unknown names and other harnesses are refused', async () => {
    const fx = fixture()
    const home = tempHome()
    const one = await run(fx, ['sync', 'codex', 'dev', '--write'], { codexHome: home })
    assert.equal(one.code, 0)
    assert.deepEqual(readdirSync(home), ['fleet-dev.config.toml'])
    assert.equal((await run(fx, ['sync', 'codex', 'dev+browser'], { codexHome: home })).code, 1)
    assert.equal((await run(fx, ['sync', 'codex', 'nope'], { codexHome: home })).code, 1)
    assert.match((await run(fx, ['sync', 'agy'], { codexHome: home })).err, /usage: loadout sync codex/)
  })

  it('exec -- codex: the synced profile plus -c for session patches, and the loadout env', async () => {
    const fx = fixture()
    const home = tempHome()
    await run(fx, ['sync', 'codex', 'dev', '--write'], { codexHome: home })
    const calls = []
    const spawn = (cmd, args, env) => (calls.push({ cmd, args, env }), 0)
    const r = await run(fx, ['exec', 'dev', '--add', 'skills:loop', '--', 'codex', 'exec', 'hi'], { codexHome: home, spawn })
    assert.equal(r.code, 0, r.err)
    assert.deepEqual(calls[0].args, ['--profile', 'fleet-dev', '-c', 'skills.config=[{name="loop",enabled=true}]', 'exec', 'hi'])
    assert.equal(calls[0].env.FLEET_LOADOUT, 'dev')
    assert.doesNotMatch(r.err, /not applied/)
  })

  it('exec -- codex without a synced profile still applies the loadout through -c, and says so', async () => {
    const calls = []
    const r = await run(fixture(), ['exec', 'dev', '--', 'codex'], { codexHome: tempHome(), spawn: (cmd, args) => (calls.push(args), 0) })
    assert.equal(r.code, 0)
    assert.match(r.err, /fleet-dev is missing: run `loadout sync codex`/)
    assert.ok(calls[0].includes('-c') && !calls[0].includes('--profile'))
  })

  it('exec -- codex refuses a caller --profile or a -c that switches plugins, skills or servers', async () => {
    for (const extra of [['--profile', 'other'], ['-c', 'plugins={"x@y"={enabled=true}}']]) {
      const r = await run(fixture(), ['exec', 'dev', '--', 'codex', ...extra], { codexHome: tempHome(), spawn: () => 0 })
      assert.equal(r.code, 1)
      assert.match(r.err, /the loadout sets these/)
    }
  })

  it('exec -- agy: env only, and the loadout is reported as not applied', async () => {
    const calls = []
    const r = await run(fixture(), ['exec', 'dev', '--', 'agy'], { spawn: (cmd, args, env) => (calls.push({ args, env }), 0) })
    assert.equal(r.code, 0)
    assert.deepEqual(calls[0].args, [])
    assert.equal(calls[0].env.FLEET_LOADOUT, 'dev')
    assert.match(r.err, /not applied on agy/)
    assert.doesNotMatch(r.err, /is not installed/)
  })

  it('a Codex inventory failure leaves an env-only launch with a warning', async () => {
    const calls = []
    const r = await run(fixture(), ['exec', 'dev', '--', 'codex'], {
      codexHome: tempHome(),
      codexInventory: () => {
        throw new Error('codex is not installed or not on PATH')
      },
      spawn: (cmd, args) => (calls.push(args), 0),
    })
    assert.equal(r.code, 0)
    assert.deepEqual(calls[0], [])
    assert.match(r.err, /codex is not installed.*not applied on codex; env only/)
  })
})

describe('Codex servers a plugin brings (reported on 0.43.5)', () => {
  it('reads the servers config.toml defines', () => {
    const toml = '[mcp_servers.node_repl]\ncommand = "x"\n\n[mcp_servers.node_repl.env]\nA = "1"\n\n[mcp_servers."odd name"]\nurl = "u"\n'
    assert.deepEqual(configuredServers(toml), ['node_repl', 'odd name'])
  })
  it('never overrides a server config.toml does not define (codex_app: "invalid transport")', () => {
    const inv = { plugins: [], skills: [], mcp: [{ name: 'codex_app', command: ['x'] }, { name: 'node_repl', command: ['y'] }], configured: ['node_repl'] }
    const r = { errors: [], items: { plugins: [], skills: [], mcp: [] }, catalog: { plugins: {}, mcp: {} } }
    const st = codexState(r, inv)
    assert.deepEqual(Object.keys(st.mcp), ['node_repl'])
    assert.ok(!overrideArgs(st).join(' ').includes('codex_app'))
  })
})
