import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { NEUTRAL, alignRecords, etimeSeconds, leftoverLines, parseArgs, readClaude, readCodex, staleSessions, tomlSection, update } from '../scripts/update.mjs'

const M = 'mk'
const json = (f) => JSON.parse(readFileSync(f, 'utf8'))
const put = (f, v) => {
  mkdirSync(join(f, '..'), { recursive: true })
  writeFileSync(f, typeof v === 'string' ? v : JSON.stringify(v, null, 2))
}

/**
 * A fake account: a Claude config dir (known_marketplaces + installed_plugins + the marketplace copy) and a fake
 * `claude` that edits those files the way the real CLI is documented to. `offer` is what the marketplace's default
 * branch has; `tags` what each tag has. Nothing real runs.
 */
function account({ ref = null, present = true, user = { fleet: '1.0.0', guard: '1.0.0', extras: '1.0.0' }, locals = [], offer = '2.0.0', tags = { 'v1.5.0': '1.5.0' }, broken = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'fleet-update-'))
  const dir = join(root, 'cfg')
  const mroot = join(dir, 'plugins', 'marketplaces', M)
  const known = join(dir, 'plugins', 'known_marketplaces.json')
  const inst = join(dir, 'plugins', 'installed_plugins.json')
  const setOffer = (v) => put(join(mroot, '.claude-plugin', 'marketplace.json'), { name: M, plugins: ['fleet', 'guard', 'extras'].map((name) => ({ name, version: v, source: `./plugins/${name}` })) })
  const setKnown = (r) => put(known, { [M]: { source: { source: 'github', repo: 'o/r', ...(r ? { ref: r } : {}) }, installLocation: mroot } })
  if (present) {
    setKnown(ref)
    setOffer(ref ? tags[ref] : offer)
  } else put(known, {})
  const reg = { version: 2, plugins: {} }
  for (const [p, v] of Object.entries(user)) reg.plugins[`${p}@${M}`] = [{ scope: 'user', version: v }]
  for (const l of locals) (reg.plugins[`${l.plugin}@${M}`] ??= []).push({ scope: l.scope ?? 'local', projectPath: l.path, version: '1.0.0' })
  put(inst, reg)

  const calls = []
  const run = (bin, args, opts = {}) => {
    calls.push({ line: `${bin} ${args.join(' ')}`, cwd: opts.cwd ?? null, cfg: opts.env?.CLAUDE_CONFIG_DIR ?? null })
    if (bin !== 'claude') return { ok: bin === 'codex' ? false : true, stdout: '', stderr: '' }
    const [, a, b, c] = args
    const r = json(inst)
    if (a === 'marketplace' && b === 'remove') put(known, {})
    else if (a === 'marketplace' && b === 'add') {
      const t = c.split('#')[1] ?? null
      setKnown(t)
      setOffer(t ? tags[t] : offer)
    } else if ((a === 'update' || a === 'install') && !broken) {
      const v = json(join(mroot, '.claude-plugin', 'marketplace.json')).plugins.find((p) => `${p.name}@${M}` === b).version
      r.plugins[b] = [...(r.plugins[b] ?? []).filter((e) => e.projectPath), { scope: 'user', version: v }]
      put(inst, r)
    } else if (a === 'uninstall') {
      r.plugins[b] = r.plugins[b].filter((e) => e.projectPath !== opts.cwd)
      put(inst, r)
    }
    return { ok: true, stdout: '', stderr: '' }
  }
  const lines = []
  const ctx = { env: { PATH: '/x', CLAUDE_CONFIG_DIR: dir }, home: join(root, 'home'), run, out: (s) => lines.push(s), market: M, staleSessions: () => [{ pid: 7, cmd: 'claude', started: new Date('2026-01-01T10:00:00Z'), cwd: '/w' }] }
  const go = (...argv) => update(parseArgs([...argv, '--claude-only']), ctx)
  return { root, dir, ctx, calls, lines, go, text: () => lines.join('\n'), state: () => readClaude(dir, M), changes: () => calls.filter((c) => c.line.startsWith('claude ')).map((c) => c.line) }
}

describe('fleet-update (Claude Code)', () => {
  it('follow: refreshes, updates the three at user scope, checks itself and names sessions to restart', () => {
    const a = account()
    assert.equal(a.go(), 0, a.text())
    assert.deepEqual(a.changes(), [`claude plugin marketplace update ${M}`, ...['fleet', 'guard', 'extras'].map((p) => `claude plugin update ${p}@${M} --scope user`)])
    assert.ok(a.calls.every((c) => c.cfg === a.dir), 'every call names the account')
    assert.deepEqual(a.state().user, { fleet: '2.0.0', guard: '2.0.0', extras: '2.0.0' })
    assert.match(a.text(), /pointer default branch → default branch; fleet 1\.0\.0/)
    assert.match(a.text(), /after: pointer default branch; fleet 2\.0\.0, guard 2\.0\.0, extras 2\.0\.0/)
    assert.match(a.text(), /restart to load the new versions[\s\S]*claude pid 7, started 2026-01-01 10:00, in \/w/)
  })

  it('is idempotent: a second run changes nothing and says so', () => {
    const a = account()
    a.go()
    a.lines.length = 0
    assert.equal(a.go(), 0)
    assert.match(a.text(), /nothing changed/)
  })

  it('a tag repoints with remove + add owner/repo#tag (no separate refresh), then verifies the pointer', () => {
    const a = account()
    assert.equal(a.go('v1.5.0'), 0, a.text())
    assert.deepEqual(a.changes().slice(0, 2), [`claude plugin marketplace remove ${M}`, 'claude plugin marketplace add o/r#v1.5.0'])
    assert.ok(!a.changes().includes(`claude plugin marketplace update ${M}`))
    assert.equal(a.state().ref, 'v1.5.0')
    assert.equal(a.state().user.fleet, '1.5.0')
    // back to following: `latest` drops the tag
    assert.equal(a.go('latest'), 0, a.text())
    assert.equal(a.state().ref, null)
    assert.equal(a.state().user.fleet, '2.0.0')
  })

  it('--keep leaves a pinned account on its tag', () => {
    const a = account({ ref: 'v1.5.0', user: { fleet: '1.5.0', guard: '1.5.0' } })
    assert.equal(a.go('--keep'), 0, a.text())
    assert.ok(!a.changes().some((c) => / marketplace (add|remove) /.test(c)))
    assert.equal(a.state().ref, 'v1.5.0')
    assert.equal(a.state().user.extras, '1.5.0')
    assert.throws(() => parseArgs(['--keep', 'v1']), /takes no tag/)
  })

  it('--keep never moves a plugin backwards when the pin is older than the install (#481)', () => {
    const a = account({ ref: 'v1.5.0', user: { fleet: '2.0.0', guard: '2.0.0', extras: '1.0.0' } })
    assert.equal(a.go('--keep'), 0, a.text())
    assert.equal(a.state().ref, 'v1.5.0')
    assert.deepEqual(a.state().user, { fleet: '2.0.0', guard: '2.0.0', extras: '1.5.0' }, 'older pins hold; a newer offer still updates')
    assert.ok(!a.changes().some((c) => /update (fleet|guard)@/.test(c)), a.changes().join('\n'))
    assert.match(a.text(), /warning: the pointer is pinned to v1\.5\.0, older than this account's install: fleet 2\.0\.0 kept \(the pin offers 1\.5\.0\); guard 2\.0\.0 kept.*fleet-update latest/)
    assert.doesNotMatch(a.text(), /MISMATCH/)
  })

  it('an explicit older tag still moves back (the person asked for it)', () => {
    const a = account({ user: { fleet: '2.0.0', guard: '2.0.0', extras: '2.0.0' } })
    assert.equal(a.go('v1.5.0'), 0, a.text())
    assert.equal(a.state().user.fleet, '1.5.0')
  })

  it('adds a missing marketplace and installs (not updates) at user scope', () => {
    const a = account({ present: false, user: {} })
    assert.equal(a.go(), 0, a.text())
    assert.deepEqual(a.changes(), ['claude plugin marketplace add iDVB/agent-plugins', ...['fleet', 'guard', 'extras'].map((p) => `claude plugin install ${p}@${M} --scope user`)])
  })

  it('--dry-run prints exactly the commands and changes nothing', () => {
    const a = account()
    assert.equal(a.go('v1.5.0', '--dry-run'), 0)
    assert.equal(a.calls.length, 0)
    assert.match(a.text(), /would run: claude plugin marketplace remove mk\n {2}would run: claude plugin marketplace add o\/r#v1\.5\.0\n {2}would run: claude plugin update fleet@mk --scope user/)
    assert.equal(a.state().ref, null)
  })

  it('fails loudly (exit 1, named mismatch) when a version did not land', () => {
    const a = account({ broken: true })
    assert.equal(a.go(), 1)
    assert.match(a.text(), /MISMATCH claude .*: fleet user-scope install is 1\.0\.0, the marketplace has 2\.0\.0/)
  })

  it('inside an agent session a pointer change stops before anything runs (exit 3) and names the command', () => {
    const a = account()
    a.ctx.env.CLAUDECODE = '1'
    assert.equal(a.go('v1.5.0'), 3)
    assert.equal(a.calls.length, 0)
    assert.match(a.text(), /needs the person's yes[\s\S]*fleet-update v1\.5\.0 --claude-only --yes/)
    // following needs no pointer change, so an agent may run it
    assert.equal(a.go(), 0, a.text())
  })

  it('account-wide commands run from the temp folder, never the caller\'s repo (marketplace remove rewrites a repo\'s settings)', () => {
    const a = account()
    assert.equal(a.go('v1.5.0'), 0, a.text())
    const acct = a.calls.filter((c) => !c.line.includes('uninstall'))
    assert.ok(acct.length > 0)
    for (const c of acct) assert.equal(c.cwd, NEUTRAL, c.line)
  })

  it('inside an agent session --yes (the guard asked the person) moves the pointer', () => {
    const a = account()
    a.ctx.env.CLAUDECODE = '1'
    assert.equal(a.go('v1.5.0', '--yes'), 0, a.text())
    assert.equal(a.state().ref, 'v1.5.0')
  })

  it('#313 --cleanup leaves one scope per folder: uninstalls local records (guard too), drops project and gone-folder records', () => {
    const root = mkdtempSync(join(tmpdir(), 'fleet-update-trees-'))
    const t1 = join(root, 't1')
    const t2 = join(root, 't2')
    mkdirSync(t1)
    mkdirSync(t2)
    const a = account({
      locals: [
        { plugin: 'fleet', path: t1 },
        { plugin: 'guard', path: t1 },
        { plugin: 'extras', path: t2, scope: 'project' },
        { plugin: 'extras', path: join(root, 'gone') },
      ],
    })
    a.ctx.env.CLAUDECODE = '1'
    const before = leftoverLines(a.state(), { cwd: t1 })
    assert.match(before[0], /^plugin scopes: user-scope fleet 1\.0\.0, guard 1\.0\.0, extras 1\.0\.0; 4 per-folder record\(s\) beside it in 3 folder\(s\), 1 for folders that are gone$/)
    assert.match(before[1], /^this folder's own fleet local, guard local match the user-scope version$/)
    assert.match(before[2], /--keep --cleanup removes them/)
    assert.equal(a.go('--cleanup'), 0, a.text())
    const un = a.calls.filter((c) => c.line.includes('uninstall'))
    assert.deepEqual(un.map((c) => [c.line, c.cwd]), [[`claude plugin uninstall fleet@${M} --scope local`, t1], [`claude plugin uninstall guard@${M} --scope local`, t1]])
    assert.ok(!un.some((c) => c.line.includes('--scope project')), 'a project uninstall would rewrite the committed settings')
    assert.match(a.text(), /dropped 2 record\(s\) from installed_plugins\.json .*extras@mk project in .*t2; extras@mk local in .*gone \(gone\)/)
    assert.deepEqual(a.state().locals, [])
    assert.deepEqual(a.state().user, { fleet: '2.0.0', guard: '2.0.0', extras: '2.0.0' })
    assert.deepEqual(leftoverLines(a.state(), { cwd: t1 }), [])
  })

  it('#313 --cleanup --dry-run says what it would uninstall and drop, and changes nothing', () => {
    const root = mkdtempSync(join(tmpdir(), 'fleet-update-dry-'))
    const a = account({ locals: [{ plugin: 'fleet', path: root }, { plugin: 'extras', path: root, scope: 'project' }] })
    assert.equal(a.go('--dry-run', '--cleanup'), 0)
    assert.match(a.text(), /would run: claude plugin uninstall fleet@mk --scope local in /)
    assert.match(a.text(), /would drop from .*installed_plugins\.json: extras@mk project in /)
    assert.equal(a.state().locals.length, 2)
  })

  it('--cleanup with --yes (or run by the person) removes a local guard record too; the user-scope guard stays', () => {
    const root = mkdtempSync(join(tmpdir(), 'fleet-update-yes-'))
    const a = account({ locals: [{ plugin: 'guard', path: root }] })
    a.ctx.env.CLAUDECODE = '1'
    assert.equal(a.go('--cleanup', '--yes'), 0, a.text())
    assert.deepEqual(a.calls.filter((c) => c.line.includes('uninstall')).map((c) => c.line), [`claude plugin uninstall guard@${M} --scope local`])
    assert.ok(!a.calls.some((c) => c.line.includes('--scope user') && c.line.includes('uninstall')))
  })

  it('--cleanup keeps a local record when there is no user-scope install to fall back on', () => {
    const root = mkdtempSync(join(tmpdir(), 'fleet-update-keep-'))
    const a = account({ present: false, user: {}, locals: [{ plugin: 'fleet', path: root }] })
    a.go('--dry-run', '--cleanup')
    assert.match(a.text(), /kept fleet@mk in .*: no user-scope fleet install/)
  })
})

describe('fleet-update (Codex)', () => {
  it('repoints with --ref, upgrades, adds each plugin and checks the pointer and cache versions', () => {
    const root = mkdtempSync(join(tmpdir(), 'fleet-update-codex-'))
    const home = join(root, 'codex')
    const mroot = join(root, 'snap')
    const conf = join(home, 'config.toml')
    const write = (ref) =>
      put(conf, `[marketplaces.${M}]\nsource_type = "git"\nsource = "https://example.com/o/r.git"\n${ref ? `ref = "${ref}"\n` : ''}\n${['fleet', 'guard', 'extras', 'codex-hooks'].map((p) => `[plugins."${p}@${M}"]\nenabled = true\n`).join('\n')}`)
    write(null)
    for (const p of ['fleet', 'guard', 'extras', 'codex-hooks']) mkdirSync(join(home, 'plugins', 'cache', M, p, '1.0.0'), { recursive: true })
    const offer = (v) => {
      for (const p of ['fleet', 'guard', 'extras', 'codex-hooks']) put(join(mroot, 'plugins', p, 'plugin.json'), { name: p, version: v })
      put(join(mroot, '.claude-plugin', 'marketplace.json'), { name: M, plugins: ['fleet', 'guard', 'extras', 'codex-hooks'].map((name) => ({ name, source: `./plugins/${name}` })) })
    }
    offer('2.0.0')
    const calls = []
    const run = (bin, args) => {
      calls.push(`${bin} ${args.join(' ')}`)
      if (args[0] === 'plugin' && args[1] === 'marketplace' && args[2] === 'add') {
        const i = args.indexOf('--ref')
        write(i > 0 ? args[i + 1] : null)
        offer(i > 0 ? '1.5.0' : '2.0.0')
      }
      if (args[0] === 'plugin' && args[1] === 'add') {
        const p = args[2].split('@')[0]
        const v = JSON.parse(readFileSync(join(mroot, 'plugins', p, 'plugin.json'), 'utf8')).version
        mkdirSync(join(home, 'plugins', 'cache', M, p, v), { recursive: true })
      }
      return { ok: true, stdout: '', stderr: '' }
    }
    const lines = []
    const ctx = { env: { CODEX_HOME: home }, home: root, run, out: (s) => lines.push(s), market: M, codexRoot: mroot, staleSessions: () => [] }
    assert.equal(update(parseArgs(['v1.5.0', '--codex-only']), ctx), 0, lines.join('\n'))
    assert.deepEqual(calls.slice(0, 3), [`codex plugin marketplace remove ${M}`, `codex plugin marketplace add https://example.com/o/r.git --ref v1.5.0`, `codex plugin marketplace upgrade ${M}`])
    assert.equal(readCodex(home, M, mroot).ref, 'v1.5.0')
    calls.length = 0
    lines.length = 0
    assert.equal(update(parseArgs(['--codex-only']), ctx), 0, lines.join('\n'))
    assert.deepEqual(calls, [`codex plugin marketplace remove ${M}`, `codex plugin marketplace add https://example.com/o/r.git`, `codex plugin marketplace upgrade ${M}`, ...['fleet', 'guard', 'extras', 'codex-hooks'].map((p) => `codex plugin add ${p}@${M}`)])
    assert.equal(readCodex(home, M, mroot).user.fleet, '2.0.0')
  })

  it('--keep on an old pin: no downgrade, and a plugin the pin lacks (codex-hooks) is skipped, not a failure (#481)', () => {
    const root = mkdtempSync(join(tmpdir(), 'fleet-update-codex-keep-'))
    const home = join(root, 'codex')
    const mroot = join(root, 'snap')
    const all = ['fleet', 'guard', 'extras', 'codex-hooks']
    put(join(home, 'config.toml'), `[marketplaces.${M}]\nsource_type = "git"\nsource = "https://example.com/o/r.git"\nref = "v0.40.1"\n\n${all.map((p) => `[plugins."${p}@${M}"]\nenabled = true\n`).join('\n')}`)
    for (const p of all) mkdirSync(join(home, 'plugins', 'cache', M, p, '0.46.1'), { recursive: true })
    const old = ['fleet', 'guard', 'extras']
    for (const p of old) put(join(mroot, 'plugins', p, 'plugin.json'), { name: p, version: '0.40.1' })
    put(join(mroot, '.claude-plugin', 'marketplace.json'), { name: M, plugins: old.map((name) => ({ name, source: `./plugins/${name}` })) })
    const calls = []
    const run = (bin, args) => {
      calls.push(`${bin} ${args.join(' ')}`)
      return { ok: true, stdout: '', stderr: '' }
    }
    const lines = []
    const ctx = { env: { CODEX_HOME: home }, home: root, run, out: (s) => lines.push(s), market: M, codexRoot: mroot, staleSessions: () => [] }
    assert.equal(update(parseArgs(['--keep', '--codex-only']), ctx), 0, lines.join('\n'))
    assert.deepEqual(calls, [`codex plugin marketplace upgrade ${M}`])
    assert.match(lines.join('\n'), /codex-hooks: not in this marketplace/)
  })

  it('a missing Codex is skipped with one line', () => {
    const lines = []
    const root = mkdtempSync(join(tmpdir(), 'fleet-update-nocodex-'))
    const rc = update(parseArgs(['--codex-only']), { env: { CODEX_HOME: join(root, 'none') }, home: root, run: () => ({ ok: false, stdout: '', stderr: '' }), out: (s) => lines.push(s), market: M })
    assert.equal(rc, 0)
    assert.match(lines.join('\n'), /codex: not found/)
  })
})

describe('fleet-update helpers', () => {
  it('parses arguments', () => {
    assert.equal(parseArgs(['latest']).tag, null)
    assert.equal(parseArgs(['v0.40.0']).tag, 'v0.40.0')
    assert.deepEqual(parseArgs(['--config-dir', '/a', '--config-dir', '/b']).dirs, ['/a', '/b'])
    assert.throws(() => parseArgs(['a', 'b']), /one tag only/)
    assert.throws(() => parseArgs(['--claude-only', '--codex-only']), /nothing to do/)
    assert.throws(() => parseArgs(['$(x)']), /not a tag/)
    assert.throws(() => parseArgs(['--nope']), /unknown flag/)
  })

  it('reads one TOML section', () => {
    assert.deepEqual(tomlSection('[a]\nx = "1"\n[marketplaces.m]\nsource = "s"\nref = "v1"\n[b]\nref = "no"\n', 'marketplaces.m'), { source: 's', ref: 'v1' })
  })

  it('lists claude/codex sessions started before a time, not Codex daemons', () => {
    assert.equal(etimeSeconds('03-16:55:24'), ((3 * 24 + 16) * 60 + 55) * 60 + 24)
    assert.equal(etimeSeconds('00:22'), 22)
    const ps = ' 10 01:00:00 /bin/claude\n 11 00:05 claude\n 12 2-00:00:00 /x/app-server-daemon/bin/codex\n 13 10:00 /usr/bin/codex\n 14 10:00 node\n'
    const run = (bin, args) => (bin === 'ps' ? { ok: true, stdout: ps } : { ok: true, stdout: `p${args[4]}\nn/w/${args[4]}\n` })
    const now = new Date('2026-01-01T12:00:00Z')
    const s = staleSessions(new Date('2026-01-01T11:59:00Z'), run, now)
    assert.deepEqual(s.map((x) => [x.pid, x.cmd, x.cwd]), [[10, 'claude', '/w/10'], [13, 'codex', '/w/13']])
  })
})

describe('#473 per-folder copies follow the user scope', () => {
  it('moves lagging per-folder records to the user-scope version and leaves matching and gone ones', () => {
    const dir = mkdtempSync(join(tmpdir(), 'align-'))
    const t1 = join(dir, 't1')
    const t2 = join(dir, 't2')
    const cache = join(dir, 'cache', 'fleet', '2.0.0')
    for (const d of [t1, t2, cache]) mkdirSync(d, { recursive: true })
    const reg = {
      version: 2,
      plugins: {
        [`fleet@${M}`]: [
          { scope: 'user', version: '2.0.0', installPath: cache, gitCommitSha: 'abc' },
          { scope: 'project', projectPath: t1, version: '1.0.0', installPath: '/old' },
          { scope: 'local', projectPath: t2, version: '2.0.0', installPath: cache },
          { scope: 'local', projectPath: join(dir, 'gone'), version: '1.0.0', installPath: '/old' },
        ],
        [`other@${M}`]: [{ scope: 'project', projectPath: t1, version: '0.1.0' }],
      },
    }
    put(join(dir, 'plugins', 'installed_plugins.json'), reg)
    assert.deepEqual(alignRecords(dir, { dryRun: true }).map((m) => [m.projectPath, m.from, m.to]), [[t1, '1.0.0', '2.0.0']])
    assert.equal(JSON.parse(readFileSync(join(dir, 'plugins', 'installed_plugins.json'), 'utf8')).plugins[`fleet@${M}`][1].version, '1.0.0', 'dry run writes nothing')
    assert.equal(alignRecords(dir).length, 1)
    const after = JSON.parse(readFileSync(join(dir, 'plugins', 'installed_plugins.json'), 'utf8')).plugins
    assert.deepEqual([after[`fleet@${M}`][1].version, after[`fleet@${M}`][1].installPath, after[`fleet@${M}`][1].gitCommitSha], ['2.0.0', cache, 'abc'])
    assert.equal(after[`fleet@${M}`][3].version, '1.0.0', 'a gone folder is left for --cleanup')
    assert.equal(after[`other@${M}`][0].version, '0.1.0', 'other plugins untouched')
  })

  it('doctor warns only about lagging copies and names fleet-update --keep', () => {
    const lines = leftoverLines({ user: { fleet: '2.0.0' }, locals: [{ id: `fleet@${M}`, plugin: 'fleet', scope: 'project', projectPath: '/r', version: '1.0.0' }] }, { cwd: '/r' })
    assert.match(lines[1], /^warning: this folder has its own fleet project 1\.0\.0, behind the user-scope install: `fleet-update --keep` moves/)
  })
})
