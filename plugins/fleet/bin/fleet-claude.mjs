#!/usr/bin/env node
/**
 * fleet-claude — start Claude Code on the resolved fleet loadout, from a path that never changes (#256).
 *
 * `/fleet:loadout setup` copies this file to a stable place and points a `claude()` shell function at it. At call
 * time it applies only where the folder's repo has a `fleet.config.json` (up to the git root); elsewhere it starts
 * plain claude, silently. It finds fleet (the checkout when run inside one, and the newest fleet@<marketplace> in
 * Claude Code's installed_plugins.json that serves this folder: user scope, or a project/local install for it; the
 * newer version wins and a tie goes to the checkout, #317) and runs its `loadout exec -- claude "$@"`. It never fails
 * closed: if fleet can't be found or the loadout errors before launch, it starts plain `claude` with a warning that
 * names the fleet copy, its version and the fix.
 *
 * `--emit=sh|fish` (#285) is for a shell that already had its own `claude` function (an account shim): instead of
 * starting claude, print the loadout's env and args for the rc function to apply before it calls the kept function,
 * so the shim still picks the account, config dir, extra settings and binary. sh: an eval-able script
 * (`export K='v'` lines, then `set -- 'arg' …`). fish: NUL-separated tokens: the env count, `K=V` pairs, the args.
 * On any fallback it prints nothing (exit 0), and the rc calls the kept function with the original args.
 * Claude Code doesn't document a second `--settings`, so a shim should not add its own: the account's entry in the
 * user config (`loadouts.accounts["<config dir>"].extraSettings`, #292) names its settings file, and the loadout
 * merges it into the one `--settings` value printed here.
 *
 * Self-contained on purpose (only node: imports): the copy outlives plugin versions. It hands off (#384): once it has
 * found the fleet that applies to the folder, it runs that copy's own `bin/fleet-claude.mjs` (same `main`) when that
 * is another file, so a copy written by an older `setup write` still runs the current launcher code. It falls back
 * to itself when the hand-off can't load. `setup status` and `loadout doctor` look for the marker below.
 * @fleet-launcher-hands-off
 */
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ENTRY = join('scripts', 'loadout.mjs')
const LAUNCHER = join('bin', 'fleet-claude.mjs')
/** The marker a launcher copy that hands off carries (#384). */
export const HANDS_OFF = '@fleet-launcher-hands-off'
const SELF = fileURLToPath(import.meta.url)
// Claude Code subcommands and info flags: no session starts, so no loadout.
const PASS = new Set([
  'mcp',
  'plugin',
  'plugins',
  'config',
  'doctor',
  'update',
  'upgrade',
  'install',
  'auth',
  'setup-token',
  'migrate-installer',
  'agents',
  '-v',
  '--version',
  '-h',
  '--help',
])

const semver = (v) =>
  String(v ?? '')
    .split(/[.+-]/)
    .slice(0, 3)
    .map((n) => Number.parseInt(n, 10) || 0)
const newer = (a, b) => {
  const [x, y] = [semver(a.version), semver(b.version)]
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return y[i] - x[i]
  return String(b.lastUpdated ?? '').localeCompare(String(a.lastUpdated ?? ''))
}

/** Version order of two version strings: > 0 when `a` is newer. */
const cmpVersion = (a, b) => {
  const [x, y] = [semver(a), semver(b)]
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i]
  return 0
}

/** The version in a fleet copy's .claude-plugin/plugin.json, or null. */
export function fleetVersion(root) {
  try {
    return JSON.parse(readFileSync(join(root, '.claude-plugin', 'plugin.json'), 'utf8'))?.version ?? null
  } catch {
    return null
  }
}

/** The fleet checkout around `cwd` (a folder with plugins/fleet/scripts/loadout.mjs), or null. */
export function checkoutFleet(cwd) {
  let dir = resolve(cwd)
  for (let i = 0; i < 40; i++) {
    const root = join(dir, 'plugins', 'fleet')
    if (existsSync(join(root, ENTRY)) && existsSync(join(root, '.claude-plugin', 'plugin.json')))
      return root
    const up = dirname(dir)
    if (up === dir) return null
    dir = up
  }
  return null
}

/** True when `dir` is `root` or inside it (symlinks resolved where they exist). */
function inside(dir, root) {
  const real = (p) => {
    try {
      return realpathSync(p)
    } catch {
      return resolve(p)
    }
  }
  const d = real(dir)
  const r = real(root)
  return d === r || d.startsWith(r.endsWith(sep) ? r : r + sep)
}

const expandHome = (p, home) => (p === '~' ? home : p.startsWith('~/') ? join(home, p.slice(2)) : resolve(p))
// @fleet-launcher-config-switch: the repo's fleet.config.json switches the launcher on (setup's old-copy check)
const CONFIG = 'fleet.config.json'

/**
 * The on-switch: the repo's `fleet.config.json`, looked for from `cwd` up to the git root (the first folder holding
 * `.git`), or null. A folder whose repo has none starts plain claude, whatever fleet is installed on the account, so a
 * user-scope install never widens the launcher to unrelated work folders (#307, #313).
 */
export function repoConfig(cwd) {
  let dir = resolve(cwd)
  for (let i = 0; i < 40; i++) {
    if (existsSync(join(dir, CONFIG))) return join(dir, CONFIG)
    if (existsSync(join(dir, '.git'))) return null
    const up = dirname(dir)
    if (up === dir) return null
    dir = up
  }
  return null
}

/**
 * The newest fleet@<any marketplace> install record on this Claude account that may serve `cwd`, or null: a
 * project/local install whose project is `cwd` or a folder above it, or a user-scope install. Another folder's
 * project/local install never counts. On a version tie the folder's own record wins.
 */
export function installedFleetEntry(env = process.env, home = homedir(), cwd = process.cwd()) {
  const file = join(
    env.CLAUDE_CONFIG_DIR || join(home, '.claude'),
    'plugins',
    'installed_plugins.json',
  )
  let reg
  try {
    reg = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
  const entries = Object.entries(reg?.plugins ?? {})
    .filter(([id]) => id.startsWith('fleet@'))
    .flatMap(([id, list]) => (Array.isArray(list) ? list : [list]).map((e) => e && { ...e, id }))
    .filter((e) => e?.installPath && existsSync(join(e.installPath, ENTRY)))
  const pick = (list) => list.sort(newer)[0] ?? null
  const here = pick(entries.filter((e) => e.projectPath && inside(cwd, e.projectPath)))
  const user = pick(entries.filter((e) => !e.projectPath && (e.scope === 'user' || e.scope === undefined)))
  if (here && user) return cmpVersion(fleetVersion(user.installPath) ?? user.version, fleetVersion(here.installPath) ?? here.version) > 0 ? user : here
  return here ?? user
}

/** The install path of installedFleetEntry, or null. */
export function installedFleet(env = process.env, home = homedir(), cwd = process.cwd()) {
  return installedFleetEntry(env, home, cwd)?.installPath ?? null
}

/** How a found fleet copy is named in messages: "checkout 0.29.0", "local install for /x 0.29.0". */
const copyName = (f) =>
  `${f.from === 'checkout' ? 'checkout' : f.entry.projectPath ? `${f.entry.scope ?? 'project'} install for ${f.entry.projectPath}` : 'user-scope install'} ${f.version ?? '(no version)'}`

/** How to bring a fleet copy up to date. */
const fixFor = (f) => {
  if (f.from === 'checkout') return `update that checkout (git pull in ${dirname(dirname(f.root))})`
  const scope = f.entry.projectPath ? (f.entry.scope ?? 'project') : 'user'
  return `update that install (claude plugin update ${f.entry.id} --scope ${scope}${f.entry.projectPath ? ` in ${f.entry.projectPath}` : ''})`
}

/**
 * Where fleet is for this call: { root, from: 'checkout'|'installed', version, entry?, other?, config } or null. Null
 * when the repo has no fleet.config.json (the on-switch) or no fleet copy exists. With a checkout and an install,
 * the newer version wins (#317) and a tie goes to the checkout; `other` is the copy that lost.
 */
export function findFleet({ cwd = process.cwd(), env = process.env, home = homedir() } = {}) {
  const config = repoConfig(cwd)
  if (!config) return null
  const found = []
  const co = checkoutFleet(cwd)
  if (co) found.push({ root: co, from: 'checkout', version: fleetVersion(co), config })
  const e = installedFleetEntry(env, home, cwd)
  if (e) found.push({ root: e.installPath, from: 'installed', version: fleetVersion(e.installPath) ?? e.version ?? null, entry: e, config })
  if (found.length < 2) return found[0] ?? null
  const [c, i] = found
  return cmpVersion(i.version, c.version) > 0 ? { ...i, other: c } : { ...c, other: i }
}

/** Why the launcher starts plain claude here, or null when it applies. */
export function plainReason({ cwd = process.cwd(), env = process.env, home = homedir() } = {}) {
  if (!repoConfig(cwd)) return `no ${CONFIG} in this repo (the launcher applies only where the repo turns fleet on)`
  if (!findFleet({ cwd, env, home })) return 'fleet not found (no checkout here, no fleet installed on this account)'
  return null
}

/** One line for `doctor` and `setup status`: which fleet the launcher would use here, and why (#313, #317). */
export function launcherLine({ cwd = process.cwd(), env = process.env, home = homedir() } = {}) {
  const f = findFleet({ cwd, env, home })
  if (f) {
    const vs = f.other
      ? `; ${cmpVersion(f.version, f.other.version) > 0 ? 'newer than' : 'same version as'} the ${copyName(f.other)} at ${f.other.root}`
      : ''
    return `launcher here: ${f.root} (${copyName(f)}${vs}) · on: ${f.config}`
  }
  return `launcher here: plain claude (${plainReason({ cwd, env, home })})`
}

/**
 * A warning line when this account's fleet install records sit at different versions (#307), or null: the
 * user-scope record against this folder's project/local one (else the newest project/local record anywhere). A
 * stale user-scope copy still loads in every folder without its own install, whatever the launcher does.
 */
export function installSkewLine({ cwd = process.cwd(), env = process.env, home = homedir() } = {}) {
  const file = join(env.CLAUDE_CONFIG_DIR || join(home, '.claude'), 'plugins', 'installed_plugins.json')
  let reg
  try {
    reg = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
  const all = Object.entries(reg?.plugins ?? {})
    .filter(([id]) => id.startsWith('fleet@'))
    .flatMap(([id, list]) => (Array.isArray(list) ? list : [list]).map((e) => e && { ...e, id }))
    .filter((e) => e?.version)
  const user = all.filter((e) => !e.projectPath && (e.scope === 'user' || e.scope === undefined)).sort(newer)[0]
  const locals = all.filter((e) => e.projectPath).sort(newer)
  const local = locals.find((e) => inside(cwd, e.projectPath)) ?? locals[0]
  if (!user || !local || cmpVersion(user.version, local.version) === 0) return null
  const name = (e) => (e.projectPath ? `${e.scope ?? 'project'} install for ${e.projectPath}` : 'user-scope install')
  const [old, cur] = cmpVersion(user.version, local.version) < 0 ? [user, local] : [local, user]
  const scope = old.projectPath ? (old.scope ?? 'project') : 'user'
  return `warning: fleet installs differ: ${name(old)} ${old.version} is behind the ${name(cur)} ${cur.version}; claude plugin update ${old.id} --scope ${scope}${old.projectPath ? ` in ${old.projectPath}` : ''}`
}

export const FRESH_HINT =
  'a resumed session (claude -c / --resume) is not sure to load a plugin update (#378): start a fresh session (claude, no -c) and read your checkpoint'

/**
 * Warnings when this session runs a plugin copy other than the one installed for this folder (#378), or []. The
 * loaded copies come from PATH: Claude Code puts each loaded plugin's `<config>/plugins/cache/<marketplace>/<plugin>/
 * <version>/bin` there. The installed one is this folder's project/local record (newest), else the user-scope one.
 * Run inside a session (`loadout doctor`); a shell outside one has no such PATH entries and gets [].
 */
export function loadedSkewLines({ cwd = process.cwd(), env = process.env, home = homedir() } = {}) {
  const file = join(env.CLAUDE_CONFIG_DIR || join(home, '.claude'), 'plugins', 'installed_plugins.json')
  let reg
  try {
    reg = JSON.parse(readFileSync(file, 'utf8'))?.plugins ?? {}
  } catch {
    return []
  }
  const loaded = new Map()
  for (const p of String(env.PATH ?? '').split(':')) {
    const m = /[/\\]plugins[/\\]cache[/\\]([^/\\]+)[/\\]([^/\\]+)[/\\]([^/\\]+)[/\\]bin[/\\]?$/.exec(p)
    if (m && !loaded.has(`${m[2]}@${m[1]}`)) loaded.set(`${m[2]}@${m[1]}`, m[3])
  }
  const lines = []
  for (const [id, version] of loaded) {
    const list = (Array.isArray(reg[id]) ? reg[id] : [reg[id]]).filter((e) => e?.version)
    const here = list.filter((e) => e.projectPath && inside(cwd, e.projectPath)).sort(newer)[0]
    const rec = here ?? list.filter((e) => !e.projectPath).sort(newer)[0]
    if (!rec || cmpVersion(rec.version, version) === 0) continue
    const where = rec.projectPath ? `${rec.scope ?? 'project'} install for ${rec.projectPath}` : 'user-scope install'
    lines.push(`warning: this session loaded ${id} ${version}, but the ${where} is ${rec.version}; ${FRESH_HINT}`)
  }
  return lines
}

/** The session a resume launch picks: { kind: 'continue' } | { kind: 'id'|'name', value } | null (no resume, a picker). */
export function resumeTarget(args) {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === '--') return null
    if (a === '-c' || a === '--continue') return { kind: 'continue' }
    const eq = /^--resume=(.+)$/.exec(a)
    if (eq) return target(eq[1])
    if (a === '-r' || a === '--resume') {
      const v = args[i + 1]
      return v && !v.startsWith('-') ? target(v) : null
    }
  }
  return null
  function target(v) {
    return /^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(v) ? { kind: 'id', value: v } : { kind: 'name', value: v }
  }
}

/** When a transcript's session started: the first timestamp in its first lines, as ms, or null. */
function startedAt(file) {
  let text
  try {
    text = readFileSync(file, 'utf8').slice(0, 256 * 1024)
  } catch {
    return null
  }
  const m = /"timestamp":"([^"]+)"/.exec(text)
  const t = m ? Date.parse(m[1]) : Number.NaN
  return Number.isFinite(t) ? t : null
}

/**
 * Launch notes for a resume (`-c`, `--resume <id|name>`, #378): each plugin installed for this folder (project/local
 * record, else user-scope) whose install is newer than the resumed session's start. [] when not a resume, the
 * session isn't found, or nothing was updated since. Reads only installed_plugins.json and the transcripts' text.
 */
export function resumeNoteLines(args, { cwd = process.cwd(), env = process.env, home = homedir() } = {}) {
  const want = resumeTarget(args)
  if (!want) return []
  const config = env.CLAUDE_CONFIG_DIR ? expandHome(env.CLAUDE_CONFIG_DIR, home) : join(home, '.claude')
  const dir = join(config, 'projects', resolve(cwd).replace(/[^A-Za-z0-9]/g, '-'))
  let files
  try {
    files = readdirSync(dir).filter((n) => n.endsWith('.jsonl'))
  } catch {
    return []
  }
  let file
  if (want.kind === 'id') file = files.includes(`${want.value}.jsonl`) ? join(dir, `${want.value}.jsonl`) : null
  else {
    const byAge = files.map((n) => join(dir, n)).map((f) => ({ f, t: mtime(f) })).sort((a, b) => b.t - a.t)
    if (want.kind === 'continue') file = byAge[0]?.f
    else {
      const title = JSON.stringify(want.value)
      file = byAge.find(({ f }) => {
        try {
          return readFileSync(f, 'utf8').includes(`"customTitle":${title}`)
        } catch {
          return false
        }
      })?.f
    }
  }
  const since = file ? startedAt(file) : null
  if (since == null) return []
  let reg
  try {
    reg = JSON.parse(readFileSync(join(config, 'plugins', 'installed_plugins.json'), 'utf8'))?.plugins ?? {}
  } catch {
    return []
  }
  const lines = []
  for (const [id, raw] of Object.entries(reg)) {
    const list = (Array.isArray(raw) ? raw : [raw]).filter((e) => e?.version)
    const rec = list.filter((e) => e.projectPath && inside(cwd, e.projectPath)).sort(newer)[0] ?? list.filter((e) => !e.projectPath).sort(newer)[0]
    const at = Date.parse(rec?.lastUpdated ?? '')
    if (rec && Number.isFinite(at) && at > since) lines.push(`fleet-claude: ${id} was updated to ${rec.version} after this session started; ${FRESH_HINT}`)
  }
  return lines
}

function realOr(p) {
  try {
    return realpathSync(p)
  } catch {
    return resolve(p)
  }
}

function mtime(f) {
  try {
    return statSync(f).mtimeMs
  } catch {
    return 0
  }
}

const plainSpawn = (cmd, args, env) => {
  // Claude owns the terminal; the launcher only waits, so it ignores the keyboard signals meant for Claude.
  const ignore = () => {}
  for (const s of ['SIGINT', 'SIGQUIT']) process.on(s, ignore)
  try {
    const r = spawnSync(cmd, args, { stdio: 'inherit', env })
    if (r.error) {
      process.stderr.write(`fleet-claude: ${r.error.message}\n`)
      return 127
    }
    return r.status ?? 1
  } finally {
    for (const s of ['SIGINT', 'SIGQUIT']) process.off(s, ignore)
  }
}

const sq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`

/** What `--emit` prints: the env that differs from `base` and the full argument list, in the shell's format. */
export function emitFor(format, base, env, args) {
  const keys = Object.keys(env).filter((k) => env[k] !== base[k] && /^[A-Za-z_][A-Za-z0-9_]*$/.test(k))
  if (format === 'fish') return [String(keys.length), ...keys.map((k) => `${k}=${env[k]}`), ...args].map((t) => `${t}\0`).join('')
  const lines = keys.map((k) => `export ${k}=${sq(env[k])}`)
  lines.push(`set -- ${args.map(sq).join(' ')}`.trimEnd())
  return `${lines.join('\n')}\n`
}

/**
 * Run claude on the loadout. ctx: { cwd, env, home, spawn(cmd, args, env) → status, err(line), load(root) → module }.
 * With `--emit=sh|fish` first, ctx.write(text) gets the emit output instead (default stdout) and nothing is spawned.
 * Returns the exit status.
 */
/** Launcher flags fleet reads and claude never sees (#396); claude itself has none of these names. */
const FLEET_FLAGS = new Map([
  ['-l', '--loadout'],
  ['--loadout', '--loadout'],
  ['--role', '--role'],
  ['--add', '--add'],
  ['--trim', '--trim'],
])

/**
 * Split the launcher's args into fleet's loadout flags and claude's own (#396): `claude -l coordinator -c` →
 * `{ fleet: ['--loadout', 'coordinator'], claude: ['-c'] }`. `--flag=value` works too. Scanning stops at `--`
 * (everything after it is claude's). A flag with no value is left to claude, which reports it.
 */
export function splitLaunchArgs(args) {
  const fleet = []
  const claude = []
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === '--') {
      claude.push(...args.slice(i))
      break
    }
    const eq = /^(--[a-z]+)=(.*)$/.exec(a)
    const name = FLEET_FLAGS.get(eq ? eq[1] : a)
    if (name && eq) fleet.push(name, eq[2])
    else if (name && i + 1 < args.length) fleet.push(name, args[++i])
    else claude.push(a)
  }
  return { fleet, claude }
}

/** Load a script module of the fleet copy that applies (`scripts/<name>.mjs`), or null when that copy has none. */
async function loadScript(root, name) {
  const file = join(root, 'scripts', `${name}.mjs`)
  if (!existsSync(file)) return null
  try {
    return await import(pathToFileURL(realpathSync(file)).href)
  } catch {
    return null
  }
}

/** True when claude's args already name the session. */
const hasName = (args) => args.some((a, i) => (a === '--name' || a === '-n' || a.startsWith('--name=')) && !args.slice(0, i).includes('--'))

/** Start `pane-name.mjs wait` in the background: once Herdr sees this pane's agent, it gets FLEET_AGENT_NAME. */
function detachNameDefault(root, env) {
  const child = spawn(process.execPath, [join(root, 'scripts', 'pane-name.mjs'), 'wait'], { detached: true, stdio: 'ignore', env })
  child.unref()
}

export async function main(argv, ctx = {}) {
  const env = ctx.env ?? process.env
  const err = ctx.err ?? ((s) => process.stderr.write(`${s}\n`))
  const emit = /^--emit=(sh|fish)$/.exec(argv[0] ?? '')?.[1]
  const split = splitLaunchArgs(emit ? argv.slice(argv[1] === '--' ? 2 : 1) : argv)
  const args = split.claude
  const write = ctx.write ?? ((s) => process.stdout.write(s))
  // In emit mode "spawning" claude means printing its env and args for the shell's kept claude function.
  const spawn = emit
    ? (_cmd, a, e) => (write(emitFor(emit, env, e ?? env, a)), 0)
    : (ctx.spawn ?? plainSpawn)
  const plain = (why) => {
    if (why) err(`fleet-claude: ${why}; starting ${emit ? 'your claude function without the loadout' : 'plain claude'}`)
    else if (split.fleet.length) err(`fleet-claude: ${split.fleet.join(' ')} ignored: the launcher is off for this start`)
    // Strip fleet's flags on the way to claude, which would reject them; emit prints only the args then.
    if (emit) return split.fleet.length ? (write(emitFor(emit, env, env, args)), 0) : 0
    return spawn('claude', args, env)
  }
  if (env.FLEET_LAUNCHER === 'off' || PASS.has(args[0])) return plain(null)
  // The on-switch: a repo without fleet.config.json starts plain claude, with no line (unrelated work folders).
  if (!repoConfig(ctx.cwd ?? process.cwd())) return plain(null)
  const fleet = findFleet({ cwd: ctx.cwd, env, home: ctx.home })
  // #384: run the launcher of the fleet that applies here, when it is another file than this copy
  if (fleet && !ctx.delegated) {
    const theirs = join(fleet.root, LAUNCHER)
    if (existsSync(theirs) && realOr(theirs) !== realOr(ctx.self ?? SELF)) {
      let next = null
      try {
        next = (await (ctx.loadLauncher ?? ((p) => import(pathToFileURL(realpathSync(p)).href)))(theirs))?.main
      } catch (e) {
        err(`fleet-claude: can't run the launcher of the ${copyName(fleet)} (${e.message.split('\n')[0]}); using this copy`)
      }
      if (typeof next === 'function') return next(argv, { ...ctx, delegated: true })
    }
  }
  // #378: a resume after a plugin update may not load it; one stderr line per updated plugin, never in the session
  if (env.FLEET_LAUNCH_NOTES !== 'off') {
    try {
      for (const l of resumeNoteLines(args, { cwd: ctx.cwd, env, home: ctx.home })) err(l)
    } catch {}
  }
  if (!fleet) return plain(plainReason({ cwd: ctx.cwd, env, home: ctx.home }))
  let mod
  try {
    mod = await (
      ctx.load ?? ((root) => import(pathToFileURL(realpathSync(join(root, ENTRY))).href))
    )(fleet.root)
  } catch (e) {
    return plain(`can't load fleet's loadout from the ${copyName(fleet)} at ${fleet.root} (${e.message.split('\n')[0]}); ${fixFor(fleet)}`)
  }
  // The coordinator seat of this Herdr workspace (scripts/seat.mjs): a plain start takes it when no live agent holds
  // it, and comes back with the seat's loadout and name; `-l coordinator` takes it too; anything else gets the default.
  const seatMod = ctx.seat ?? (await loadScript(fleet.root, 'seat'))
  let seat = null
  if (seatMod?.seatStart) {
    try {
      seat = seatMod.seatStart({ env, cwd: ctx.cwd ?? process.cwd(), home: ctx.home, flags: [...split.fleet], herdr: ctx.herdr })
      split.fleet.splice(0, split.fleet.length, ...seat.flags)
      if (seat.note) err(seat.note)
    } catch (e) {
      err(`fleet-claude: coordinator seat skipped (${e.message.split('\n')[0]})`)
    }
  }
  // The name this pane's agent should have (#368): the seat's when it took the seat, else the pane's saved name (not
  // when this start just left the coordinator's pane). Passed as --name, so loadout exec sets FLEET_AGENT_NAME, and
  // a background pane-name restore re-applies it in Herdr whichever plugin copy Claude Code loads.
  const pane = env.HERDR_PANE_ID
  if (pane && !hasName(args)) {
    let name = seat?.name ?? null
    if (!name && !seat?.freed) {
      const pn = ctx.paneName ?? (await loadScript(fleet.root, 'pane-name'))
      try {
        name = pn?.readName?.(ctx.cwd ?? process.cwd(), pane)?.name ?? null
      } catch {}
    }
    if (name) {
      const end = args.indexOf('--')
      args.splice(end < 0 ? args.length : end, 0, '--name', name)
      try {
        ;(ctx.detachName ?? detachNameDefault)(fleet.root, { ...env, FLEET_AGENT_NAME: name })
      } catch {}
    }
  }
  let launched = null
  const errors = []
  const status = await mod.main(['exec', ...split.fleet, '--', 'claude', ...args], {
    cwd: ctx.cwd,
    home: ctx.home,
    env,
    err: (s) => (launched ? err(s) : errors.push(s)),
    spawn: (cmd, a, e) => {
      for (const w of errors.splice(0)) err(w)
      launched = { status: spawn(cmd, a, e) }
      return launched.status
    },
  })
  if (launched) return launched.status
  for (const e of errors) err(e)
  // A key this copy doesn't know is most often a config written by a newer fleet (#317); the resolver keeps it an error.
  if (errors.some((e) => /unknown key/.test(e)))
    return plain(`this fleet copy (${copyName(fleet)} at ${fleet.root}) is older than your config (or a key is misspelled); ${fixFor(fleet)}`)
  return plain(`loadout failed before launch (exit ${status}) with the fleet ${copyName(fleet)} at ${fleet.root}; fix the error above, or ${fixFor(fleet)}`)
}

const self = process.argv[1] ? pathToFileURL(realpathSync(process.argv[1])).href : ''
if (import.meta.url === self) process.exitCode = await main(process.argv.slice(2))
