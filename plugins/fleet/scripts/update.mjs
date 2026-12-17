#!/usr/bin/env node
/**
 * fleet-update — move an account's one user-scope install of fleet, guard and extras to a release, for Claude Code
 * and Codex. Never touches repo files.
 *
 *   fleet-update [<tag>|latest|--keep] [--config-dir <dir>]… [--claude-only|--codex-only] [--dry-run] [--cleanup] [--yes]
 *                [--marketplace <name>] [--source <owner/repo|git url>]
 *
 * The pointer: each account's copy of the marketplace either follows the default branch (no tag, or `latest`) or
 * names a release tag (`v0.40.0`); the public repo is tagged once per release. The pointer is set by removing the
 * marketplace and adding it again with the tag (Claude Code: `<source>#<tag>`; Codex: `--ref <tag>`), and only when
 * it differs. Then the marketplace is refreshed (`marketplace update` / `upgrade`) and each plugin is updated or
 * installed at user scope.
 *
 * Self-check: a real run reads the account's marketplace pointer and install records before and after, prints the
 * versions, and exits 1 naming each mismatch (pointer not set, or a plugin not at the marketplace's version).
 * --dry-run prints exactly the commands a real run would start with, and changes nothing.
 *
 * Inside an agent session the pointer change (marketplace remove/add) needs the person's yes: without --yes the run
 * stops with exit 3 before changing anything; with --yes it runs, and the guard asks the person on every real
 * fleet-update run in an agent session. Refreshing and updating need no person.
 *
 * --keep: leave each account's pointer where it is (a missing marketplace is added, following the default branch);
 * `loadout setup write` uses it to add what is missing without moving an account off its release. It never moves a
 * plugin backwards (#481): when the pin offers an older version than the installed one, or doesn't offer the plugin,
 * that plugin is left as it is and the run warns about the stale pin (`fleet-update latest` follows the default branch).
 *
 * --cleanup (#313): after the update, removes this account's per-folder records of the three plugins, so each folder
 * has one scope: the account's user-scope install, which serves every tree since 0.40. A local-scope record in an
 * existing folder goes through `claude plugin uninstall --scope local` there (it edits that folder's gitignored local
 * settings). A project-scope record, or any record whose folder is gone, is dropped from installed_plugins.json
 * itself: `uninstall --scope project` would rewrite the repo's committed .claude/settings.json. A repo whose committed
 * settings enable the plugins may plant a project record again on its next session; `loadout doctor` lists them.
 * Nothing is removed for a plugin with no user-scope install to fall back on.
 *
 * Restarts: a running session keeps the version it started with. When a version changed, the run lists the
 * running claude/codex processes that started before it (pid, start time, folder).
 *
 * Exit: 0 done, 1 a step failed or the self-check found a mismatch, 2 bad arguments, 3 needs the person.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isMain } from './lib/is-main.mjs'

export const PLUGINS = ['fleet', 'guard', 'extras']
/** Codex also gets codex-hooks: the three plugins' Codex hooks in one plugin that doesn't change per release (#472). */
export const CODEX_PLUGINS = [...PLUGINS, 'codex-hooks']
export const DEFAULT_SOURCE = 'iDVB/agent-plugins'
const HERE = dirname(fileURLToPath(import.meta.url))

const readJson = (file) => {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

/** -1/0/1 on dotted numeric versions; null sorts first. */
export function cmpVersion(a, b) {
  if (a === b) return 0
  if (a == null) return -1
  if (b == null) return 1
  const pa = String(a).split(/[.-]/).map((x) => (/^\d+$/.test(x) ? Number(x) : x))
  const pb = String(b).split(/[.-]/).map((x) => (/^\d+$/.test(x) ? Number(x) : x))
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] ?? 0
    const y = pb[i] ?? 0
    if (x === y) continue
    if (typeof x === 'number' && typeof y === 'number') return x < y ? -1 : 1
    return String(x) < String(y) ? -1 : 1
  }
  return 0
}

/** The marketplace this fleet copy came from: `<config>/plugins/cache/<m>/fleet/<v>/`, else the checkout's manifest. */
export function ownMarketplace(root = resolve(HERE, '..')) {
  const m = /[/\\]plugins[/\\]cache[/\\]([^/\\]+)[/\\]fleet[/\\][^/\\]+[/\\]?$/.exec(root)
  if (m) return m[1]
  return readJson(join(root, '..', '..', '.claude-plugin', 'marketplace.json'))?.name ?? null
}

/** The version a marketplace copy at `root` offers for `plugin`, or null. */
export function offeredVersion(root, plugin) {
  if (!root) return null
  const entry = (readJson(join(root, '.claude-plugin', 'marketplace.json'))?.plugins ?? []).find((p) => p?.name === plugin)
  if (typeof entry?.version === 'string') return entry.version
  const dir = typeof entry?.source === 'string' ? join(root, entry.source) : join(root, 'plugins', plugin)
  for (const f of ['.claude-plugin/plugin.json', '.codex-plugin/plugin.json', 'plugin.json']) {
    const v = readJson(join(dir, f))?.version
    if (typeof v === 'string') return v
  }
  return null
}

// ---------- Claude Code ----------

export function claudeDir(env = process.env, home = homedir()) {
  return env.CLAUDE_CONFIG_DIR || join(home, '.claude')
}

/** { present, ref, source, root, user: {plugin → version|null}, locals: [{id, plugin, scope, projectPath, version}] } */
export function readClaude(dir, market) {
  const known = readJson(join(dir, 'plugins', 'known_marketplaces.json'))?.[market] ?? null
  const src = known?.source ?? {}
  const source = src.repo ?? src.url ?? src.path ?? null
  const reg = readJson(join(dir, 'plugins', 'installed_plugins.json'))?.plugins ?? {}
  const user = {}
  const locals = []
  for (const plugin of PLUGINS) {
    const id = `${plugin}@${market}`
    const list = (Array.isArray(reg[id]) ? reg[id] : [reg[id]]).filter(Boolean)
    const u = list.filter((e) => !e.projectPath && (e.scope === 'user' || e.scope === undefined)).sort((a, b) => cmpVersion(b.version, a.version))[0]
    user[plugin] = u ? (u.version ?? null) : undefined
    for (const e of list) if (e.projectPath) locals.push({ id, plugin, scope: e.scope ?? 'project', projectPath: e.projectPath, version: e.version ?? null })
  }
  return { present: Boolean(known), ref: src.ref ?? null, source, root: known?.installLocation ?? null, user, locals }
}

const withRef = (source, ref) => (ref ? `${source}#${ref}` : source)

/**
 * `loadout doctor` lines (#313): the per-folder (local or project scope) records of fleet, guard and extras that sit
 * beside the account's user-scope install; [] when there are none.
 */
export function leftoverLines(state, { cwd = process.cwd() } = {}) {
  if (!state?.locals?.length) return []
  const inside = (dir, root) => dir === root || dir.startsWith(`${root}/`)
  const here = state.locals.filter((r) => inside(resolve(cwd), r.projectPath))
  const gone = state.locals.filter((r) => !existsSync(r.projectPath))
  const users = PLUGINS.filter((p) => state.user[p] !== undefined).map((p) => `${p} ${state.user[p] ?? '?'}`)
  const lines = [`plugin scopes: user-scope ${users.join(', ') || 'none'}; ${state.locals.length} per-folder record(s) beside it in ${new Set(state.locals.map((r) => r.projectPath)).size} folder(s)${gone.length ? `, ${gone.length} for folders that are gone` : ''}`]
  const lags = (r) => state.user[r.plugin] !== undefined && r.version !== state.user[r.plugin]
  const lagging = here.filter(lags)
  if (lagging.length) lines.push(`warning: this folder has its own ${lagging.map((r) => `${r.plugin} ${r.scope} ${r.version ?? '?'}`).join(', ')}, behind the user-scope install: \`fleet-update --keep\` moves every folder's copy to it (#473)`)
  else if (here.length) lines.push(`this folder's own ${here.map((r) => `${r.plugin} ${r.scope}`).join(', ')} match the user-scope version`)
  lines.push('  fleet-update keeps per-folder copies at the user-scope version; --keep --cleanup removes them instead')
  return lines
}

/** Drop install records from installed_plugins.json (atomic write). Returns how many were removed. */
export function dropRecords(dir, recs) {
  const file = join(dir, 'plugins', 'installed_plugins.json')
  const data = readJson(file)
  if (!data?.plugins) return 0
  let n = 0
  for (const rec of recs) {
    const list = data.plugins[rec.id]
    if (!list) continue
    const arr = Array.isArray(list) ? list : [list]
    const keep = arr.filter((e) => !(e && e.projectPath === rec.projectPath && (e.scope ?? 'project') === rec.scope))
    n += arr.length - keep.length
    data.plugins[rec.id] = keep
  }
  if (!n) return 0
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`)
  renameSync(tmp, file)
  return n
}

/**
 * #473: per-folder (project or local) records of fleet, guard and extras that lag the account's user-scope install,
 * moved to it: their version, installPath and commit become the user-scope record's (that copy is already in the cache),
 * so every clone and worktree loads the same version. A repo's committed enabledPlugins plants these records (and is
 * what gives guard to clones with no user-scope install), so they are kept in step rather than removed. Returns the
 * records moved: [{ id, projectPath, from, to }].
 */
export function alignRecords(dir, { dryRun = false } = {}) {
  const file = join(dir, 'plugins', 'installed_plugins.json')
  const data = readJson(file)
  if (!data?.plugins) return []
  const moved = []
  for (const [id, list] of Object.entries(data.plugins)) {
    if (!PLUGINS.includes(id.split('@')[0])) continue
    const arr = (Array.isArray(list) ? list : [list]).filter(Boolean)
    const user = arr.filter((e) => !e.projectPath && (e.scope === 'user' || e.scope === undefined)).sort((a, b) => cmpVersion(b.version, a.version))[0]
    if (!user?.version || !user.installPath || !existsSync(user.installPath)) continue
    for (const e of arr) {
      if (!e.projectPath || e.version === user.version || !existsSync(e.projectPath)) continue
      moved.push({ id, projectPath: e.projectPath, from: e.version ?? '?', to: user.version })
      if (dryRun) continue
      e.version = user.version
      e.installPath = user.installPath
      if (user.gitCommitSha) e.gitCommitSha = user.gitCommitSha
      e.lastUpdated = new Date().toISOString()
    }
  }
  if (moved.length && !dryRun) {
    const tmp = `${file}.${process.pid}.tmp`
    writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`)
    renameSync(tmp, file)
  }
  return moved
}

/**
 * --keep never moves a plugin backwards (#481): a pin to an old tag would install that tag's older versions over
 * newer ones, and a plugin the old marketplace doesn't offer (codex-hooks before 0.45) can't install at all.
 * Returns the plugins to leave as they are, with why.
 */
export function heldBack(state, plugins) {
  const held = []
  for (const p of plugins) {
    const offered = offeredVersion(state.root, p)
    if (offered == null) held.push({ plugin: p, why: `${p}: not in this marketplace` })
    else if (state.user[p] !== undefined && cmpVersion(offered, state.user[p]) < 0) held.push({ plugin: p, why: `${p} ${state.user[p]} kept (the pin offers ${offered})` })
  }
  return held
}

/** The commands that move the pointer, or []. `fresh` is true when the marketplace is (re-)added. */
export function claudePointerSteps(state, { market, want, source }) {
  if (!state.present) return { steps: [['plugin', 'marketplace', 'add', withRef(source, want)]], fresh: true }
  if ((state.ref ?? null) === (want ?? null)) return { steps: [], fresh: false }
  return {
    steps: [
      ['plugin', 'marketplace', 'remove', market],
      ['plugin', 'marketplace', 'add', withRef(state.source ?? source, want)],
    ],
    fresh: true,
  }
}

export function claudePluginSteps(state, market) {
  return PLUGINS.map((p) => (state.user[p] === undefined ? ['plugin', 'install', `${p}@${market}`, '--scope', 'user'] : ['plugin', 'update', `${p}@${market}`, '--scope', 'user']))
}

export function claudeCheck(state, { want, label, plugins = PLUGINS, held = [] }) {
  const bad = []
  if (!state.present) bad.push(`${label}: the marketplace is not added`)
  else if ((state.ref ?? null) !== (want ?? null)) bad.push(`${label}: pointer is ${state.ref ?? 'the default branch'}, wanted ${want ?? 'the default branch'}`)
  for (const p of plugins) {
    if (held.includes(p)) continue
    const offered = offeredVersion(state.root, p)
    if (state.user[p] === undefined) bad.push(`${label}: ${p} has no user-scope install`)
    else if (offered && state.user[p] !== offered) bad.push(`${label}: ${p} user-scope install is ${state.user[p]}, the marketplace has ${offered}`)
  }
  return bad
}

// ---------- Codex ----------

export function codexDir(env = process.env, home = homedir()) {
  return env.CODEX_HOME || join(home, '.codex')
}

/** The keys of one `[section]` of a TOML file (string values only; enough for marketplace entries). */
export function tomlSection(text, name) {
  const out = {}
  let inside = false
  for (const line of String(text).split('\n')) {
    const h = /^\s*\[([^\]]+)\]\s*$/.exec(line)
    if (h) {
      inside = h[1].trim() === name
      continue
    }
    if (!inside) continue
    const kv = /^\s*([A-Za-z0-9_-]+)\s*=\s*"((?:[^"\\]|\\.)*)"\s*$/.exec(line)
    if (kv) out[kv[1]] = kv[2]
  }
  return out
}

/** Codex keeps each installed version under <home>/plugins/cache/<m>/<p>/<version>/. */
export function readCodex(home, market, root = null) {
  let text = ''
  try {
    text = readFileSync(join(home, 'config.toml'), 'utf8')
  } catch {}
  const sec = tomlSection(text, `marketplaces.${market}`)
  const present = Object.keys(sec).length > 0
  const user = {}
  for (const p of CODEX_PLUGINS) {
    const enabled = new RegExp(`^\\s*\\[plugins\\."${p}@${market.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"\\]`, 'm').test(text)
    let versions = []
    try {
      versions = readdirSync(join(home, 'plugins', 'cache', market, p))
    } catch {}
    const newest = versions.sort((a, b) => cmpVersion(b, a))[0]
    user[p] = enabled && newest ? newest : undefined
  }
  const dflt = join(home, '.tmp', 'marketplaces', market)
  return { present, ref: sec.ref ?? null, source: sec.source ?? null, root: root ?? (existsSync(dflt) ? dflt : null), user }
}

export function codexPointerSteps(state, { market, want, source }) {
  const add = (src) => ['plugin', 'marketplace', 'add', src, ...(want ? ['--ref', want] : [])]
  if (!state.present) return { steps: [add(source)], fresh: true }
  if ((state.ref ?? null) === (want ?? null)) return { steps: [], fresh: false }
  return { steps: [['plugin', 'marketplace', 'remove', market], add(state.source ?? source)], fresh: true }
}

export const codexPluginSteps = (market) => CODEX_PLUGINS.map((p) => ['plugin', 'add', `${p}@${market}`])

// ---------- running sessions ----------

/** `[[dd-]hh:]mm:ss` (ps etime) → seconds, or null. */
export function etimeSeconds(t) {
  const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(String(t).trim())
  return m ? ((Number(m[1] ?? 0) * 24 + Number(m[2] ?? 0)) * 60 + Number(m[3])) * 60 + Number(m[4]) : null
}

/** Running claude/codex sessions started before `since`: [{ pid, started, cmd, cwd }] (Codex app-server daemons are not sessions). */
export function staleSessions(since, run = runCmd, now = new Date()) {
  const ps = run('ps', ['-axo', 'pid=,etime=,comm='])
  if (!ps.ok) return []
  const out = []
  for (const line of ps.stdout.split('\n')) {
    const m = /^\s*(\d+)\s+(\S+)\s+(.+?)\s*$/.exec(line)
    if (!m || /app-server-daemon/.test(m[3])) continue
    const cmd = basename(m[3])
    if (cmd !== 'claude' && cmd !== 'codex') continue
    const secs = etimeSeconds(m[2])
    if (secs === null) continue
    const started = new Date(now.getTime() - secs * 1000)
    if (!(started < since)) continue
    const l = run('lsof', ['-a', '-d', 'cwd', '-p', m[1], '-Fn'])
    const cwd = l.ok ? (l.stdout.split('\n').find((x) => x.startsWith('n'))?.slice(1) ?? null) : null
    out.push({ pid: Number(m[1]), started, cmd, cwd })
  }
  return out
}

// ---------- runner ----------

/**
 * Account-wide commands run from the system temp folder, never the caller's folder: run inside a repo, `claude plugin
 * marketplace remove` also rewrites that repo's committed .claude/settings.json (drops enabledPlugins and the marketplace).
 * Only a per-folder uninstall (--cleanup) runs in its own folder, and that writes the gitignored local settings.
 */
export const NEUTRAL = realpathSync(tmpdir())

export function runCmd(bin, args, { env, cwd, timeout = 300000 } = {}) {
  const r = spawnSync(bin, args, { env, cwd, encoding: 'utf8', timeout })
  return { ok: r.status === 0, stdout: r.stdout ?? '', stderr: r.stderr ?? '', error: r.error?.message ?? null }
}

const lastLine = (r) => (r.error ?? (r.stderr.trim() || r.stdout.trim()).split('\n').pop()) || 'no output'
const q = (a) => (/^[\w@%+=:,./#-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`)
const show = (bin, args) => [bin, ...args].map(q).join(' ')
const fmt = (v) => (v === undefined ? 'not installed' : (v ?? '(no version)'))
const ptr = (r) => r ?? 'default branch'

/** True inside a Claude Code or Codex agent session. */
export const inAgent = (env) => env.CLAUDECODE === '1' || Boolean(env.CODEX_THREAD_ID) || Boolean(env.CODEX_SANDBOX)

export function parseArgs(argv) {
  const o = { tag: null, dirs: [], claude: true, codex: true, dryRun: false, cleanup: false, keep: false, yes: false, market: null, source: null }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const val = () => {
      if (argv[i + 1] === undefined) throw new Error(`${a} needs a value`)
      return argv[++i]
    }
    if (a === '--config-dir') o.dirs.push(val())
    else if (a === '--claude-only') o.codex = false
    else if (a === '--codex-only') o.claude = false
    else if (a === '--dry-run') o.dryRun = true
    else if (a === '--cleanup') o.cleanup = true
    else if (a === '--keep') o.keep = true
    else if (a === '--yes') o.yes = true
    else if (a === '--marketplace') o.market = val()
    else if (a === '--source') o.source = val()
    else if (a === '-h' || a === '--help') o.help = true
    else if (a.startsWith('-')) throw new Error(`unknown flag ${a}`)
    else if (o.tag === null) o.tag = a
    else throw new Error(`one tag only (got ${o.tag} and ${a})`)
  }
  if (!o.claude && !o.codex) throw new Error('--claude-only and --codex-only together leave nothing to do')
  if (o.keep && o.tag !== null) throw new Error('--keep keeps the current pointer; it takes no tag')
  if (o.tag === 'latest') o.tag = null
  if (o.tag !== null && !/^[\w][\w.+-]*$/.test(o.tag)) throw new Error(`not a tag: ${o.tag}`)
  return o
}

/**
 * Run the update. `ctx`: { env, home, run(bin, args, {env, cwd}), out(line), err(line), now(), market, codexRoot }.
 * @returns exit code
 */
export function update(o, ctx) {
  const env = ctx.env ?? process.env
  const home = ctx.home ?? homedir()
  const run = ctx.run ?? runCmd
  const out = ctx.out ?? ((s) => process.stdout.write(`${s}\n`))
  const market = o.market ?? ctx.market ?? ownMarketplace()
  if (!market) {
    out('fleet-update: cannot tell which marketplace this fleet came from; pass --marketplace <name>')
    return 2
  }
  const source = o.source ?? DEFAULT_SOURCE
  const want = o.tag
  // --keep (setup): leave an added marketplace's pointer as it is; a missing one is added following the default branch
  const wantFor = (s) => (o.keep ? (s.present ? s.ref : null) : want)
  const agent = inAgent(env)
  const started = ctx.now ? ctx.now() : new Date()
  let failed = false
  const changed = []

  const targets = []
  if (o.claude) {
    const dirs = o.dirs.length ? o.dirs : [claudeDir(env, home)]
    for (const d of dirs) {
      const dir = resolve(d.replace(/^~(?=$|\/)/, home))
      const runEnv = { ...env, CLAUDE_CONFIG_DIR: dir }
      targets.push({
        kind: 'claude',
        label: `claude ${dir}`,
        dir,
        read: () => readClaude(dir, market),
        pointer: (s) => claudePointerSteps(s, { market, want: wantFor(s), source }),
        refresh: [['plugin', 'marketplace', 'update', market]],
        plugins: (s) => claudePluginSteps(s, market),
        check: (s, label, w, held) => claudeCheck(s, { want: w, label, held }),
        exec: (args, cwd = NEUTRAL) => run('claude', args, { env: runEnv, cwd }),
      })
    }
  }
  if (o.codex) {
    const ch = codexDir(env, home)
    const codexThere = existsSync(join(ch, 'config.toml')) || run('codex', ['--version'], { env }).ok
    if (!codexThere) out(`codex: not found (no ${join(ch, 'config.toml')}); skipped`)
    else
      targets.push({
        kind: 'codex',
        label: `codex ${ch}`,
        read: () => readCodex(ch, market, ctx.codexRoot ?? null),
        pointer: (s) => codexPointerSteps(s, { market, want: wantFor(s), source }),
        refresh: [['plugin', 'marketplace', 'upgrade', market]],
        plugins: () => codexPluginSteps(market),
        list: CODEX_PLUGINS,
        check: (s, label, w, held) => claudeCheck(s, { want: w, label, plugins: CODEX_PLUGINS, held }),
        exec: (args, cwd = NEUTRAL) => run('codex', args, { env, cwd }),
      })
  }

  // The pointer change is the person's inside an agent session: say so before anything runs.
  // With --yes the guard has asked the person (it asks on every real fleet-update run in an agent session).
  if (agent && !o.dryRun && !o.yes) {
    const blocked = targets.filter((t) => t.pointer(t.read()).steps.length)
    if (blocked.length) {
      out(`fleet-update: moving the marketplace pointer (${blocked.map((t) => t.label).join('; ')}) adds or removes a marketplace, which needs the person's yes. Nothing was changed. Run it again with --yes: the guard asks the person once:`)
      const args = [o.keep ? '--keep' : (want ?? 'latest'), ...o.dirs.flatMap((d) => ['--config-dir', d]), ...(o.claude ? [] : ['--codex-only']), ...(o.codex ? [] : ['--claude-only'])]
      out(`  ${show('fleet-update', [...args, '--yes'])}`)
      return 3
    }
  }

  for (const t of targets) {
    const before = t.read()
    const w = wantFor(before)
    const list = t.list ?? PLUGINS
    out(`${t.label}: pointer ${before.present ? ptr(before.ref) : 'marketplace not added'} → ${ptr(w)}; ${list.map((p) => `${p} ${fmt(before.user[p])}`).join(', ')}`)
    const { steps, fresh } = t.pointer(before)
    const bin = t.kind
    if (o.dryRun) {
      for (const s of [...steps, ...(fresh && t.kind === 'claude' ? [] : t.refresh), ...t.plugins(before)]) out(`  would run: ${show(bin, s)}`)
      if (fresh && before.present) out('  (removing the marketplace may drop its install records; then each plugin installs instead of updating)')
      if (o.cleanup && t.kind === 'claude') cleanup(before, t, { out, dryRun: true })
      else if (t.kind === 'claude') {
        const moved = (t.alignRecords ?? alignRecords)(t.dir, { dryRun: true })
        if (moved.length) out(`  would move per-folder copies to the user-scope version: ${moved.map((m) => `${m.id} ${m.from} in ${m.projectPath}`).join('; ')}`)
      }
      continue
    }
    let ok = true
    for (const s of [...steps, ...(fresh && t.kind === 'claude' ? [] : t.refresh)]) {
      const r = t.exec(s)
      out(`  ${show(bin, s)}: ${r.ok ? 'ok' : `failed (${lastLine(r)})`}`)
      if (!r.ok) {
        ok = false
        break
      }
    }
    let held = []
    if (ok) {
      const mid = t.read()
      held = o.keep ? heldBack(mid, list) : []
      if (held.length)
        out(`  warning: the pointer is pinned to ${ptr(w)}, older than this account's install: ${held.map((h) => h.why).join('; ')}. Nothing is moved backwards; \`fleet-update latest\` follows the default branch (#481)`)
      const skip = new Set(held.map((h) => `${h.plugin}@${market}`))
      for (const s of t.plugins(mid).filter((s) => !skip.has(s[2]))) {
        const r = t.exec(s)
        out(`  ${show(bin, s)}: ${r.ok ? 'ok' : `failed (${lastLine(r)})`}`)
        if (!r.ok) ok = false
      }
    }
    const after = t.read()
    out(`  after: pointer ${after.present ? ptr(after.ref) : 'marketplace not added'}; ${list.map((p) => `${p} ${fmt(after.user[p])}`).join(', ')}`)
    const bad = t.check(after, t.label, w, held.map((h) => h.plugin))
    for (const b of bad) out(`  MISMATCH ${b}`)
    if (!ok || bad.length) failed = true
    for (const p of list) if (before.user[p] !== after.user[p]) changed.push(`${t.kind} ${p}`)
    // Codex trusts hooks by the plugin's contents: only codex-hooks carries them, so only its change needs a trust (#472).
    if (t.kind === 'codex' && before.user['codex-hooks'] !== after.user['codex-hooks'])
      out('  codex: the hooks plugin changed; open codex once and choose "Trust all and continue", then restart Codex sessions (until then Codex skips the guard)')

    if (o.cleanup && t.kind === 'claude') failed = cleanup(after, t, { out }) || failed
    // #473: without --cleanup, per-folder copies follow the user scope instead of lagging behind it.
    else if (t.kind === 'claude' && ok) {
      try {
        const moved = (t.alignRecords ?? alignRecords)(t.dir)
        if (moved.length) out(`  per-folder copies moved to the user-scope version: ${moved.map((m) => `${m.id} ${m.from}→${m.to} in ${m.projectPath}`).join('; ')}`)
      } catch (e) {
        out(`  per-folder copies: could not move them (${e.message}); \`fleet-update --keep --cleanup\` removes them instead`)
      }
    }
  }
  if (o.dryRun) return 0

  if (changed.length) {
    const stale = (ctx.staleSessions ?? staleSessions)(started, run)
    if (stale.length) {
      out(`restart to load the new versions (${changed.join(', ')} changed); these sessions started before this run:`)
      for (const s of stale) out(`  ${s.cmd} pid ${s.pid}, started ${s.started.toISOString().slice(0, 16).replace('T', ' ')}${s.cwd ? `, in ${s.cwd}` : ''}`)
      out('  in Herdr, a session runs `loadout restart` to load it (same loadout and pane, conversation kept); outside, start it fresh. Each start reads the account it runs on.')
    } else out(`changed: ${changed.join(', ')}; no running session started before this run`)
  } else out('nothing changed: every plugin was already at the marketplace version')
  return failed ? 1 : 0
}

/** Remove per-folder records so each folder has one scope (#313). Returns true when something failed. */
function cleanup(state, t, { out, dryRun = false }) {
  let failed = false
  if (!state.locals.length) {
    out('  cleanup: no per-folder records')
    return false
  }
  const drop = []
  for (const rec of state.locals) {
    if (state.user[rec.plugin] === undefined) {
      out(`  cleanup: kept ${rec.id} in ${rec.projectPath}: no user-scope ${rec.plugin} install to fall back on`)
      continue
    }
    if (rec.scope === 'project' || !existsSync(rec.projectPath)) {
      drop.push(rec)
      continue
    }
    const args = ['plugin', 'uninstall', rec.id, '--scope', 'local']
    if (dryRun) {
      out(`  would run: ${show('claude', args)} in ${rec.projectPath}`)
      continue
    }
    const r = t.exec(args, rec.projectPath)
    out(`  cleanup: ${show('claude', args)} in ${rec.projectPath}: ${r.ok ? 'ok' : `failed (${lastLine(r)})`}`)
    if (!r.ok) failed = true
  }
  if (drop.length) {
    const what = drop.map((r) => `${r.id} ${r.scope} in ${r.projectPath}${existsSync(r.projectPath) ? '' : ' (gone)'}`)
    if (dryRun) out(`  would drop from ${join(t.dir, 'plugins', 'installed_plugins.json')}: ${what.join('; ')}`)
    else {
      try {
        const n = (t.dropRecords ?? dropRecords)(t.dir, drop)
        out(`  cleanup: dropped ${n} record(s) from installed_plugins.json (project scope, or the folder is gone; the repo's committed settings untouched): ${what.join('; ')}`)
      } catch (e) {
        out(`  cleanup: could not drop ${what.join('; ')}: ${e.message}`)
        failed = true
      }
    }
  }
  return failed
}

export function main(argv, ctx = {}) {
  let o
  try {
    o = parseArgs(argv)
  } catch (e) {
    process.stderr.write(`fleet-update: ${e.message}\n`)
    return 2
  }
  if (o.help) {
    const src = readFileSync(fileURLToPath(import.meta.url), 'utf8')
    process.stdout.write(`${/\/\*\*([\s\S]*?)\*\//.exec(src)[1].replace(/^ \* ?/gm, '').trim()}\n`)
    return 0
  }
  return update(o, ctx)
}

if (isMain(import.meta.url)) process.exitCode = main(process.argv.slice(2))
