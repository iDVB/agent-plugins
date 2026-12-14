#!/usr/bin/env node
/**
 * fleet-claude — start Claude Code on the resolved fleet loadout, from a path that never changes (#256).
 *
 * `/fleet:loadout setup` copies this file to a stable place and points a `claude()` shell function at it. At call
 * time it finds fleet (the checkout when run inside one, else the newest fleet@<marketplace> installed for this
 * folder in Claude Code's installed_plugins.json; a user-scope install only with `launch` "all", #313) and runs its `loadout exec -- claude "$@"`. It never fails closed: if fleet can't be found
 * or the loadout errors before launch, it starts plain `claude` with a one-line warning.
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
 * Self-contained on purpose (only node: imports): the copy outlives plugin versions.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

const ENTRY = join('scripts', 'loadout.mjs')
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

const LAUNCH = ['installed-here', 'all']
const expandHome = (p, home) => (p === '~' ? home : p.startsWith('~/') ? join(home, p.slice(2)) : resolve(p))

/**
 * Where the launcher applies on this Claude account (#313), from the user config (`~/.config/fleet/config.json`):
 * `loadouts.launch` for the default config dir, `loadouts.accounts["<config dir>"].launch` for any other.
 * `installed-here` (the default): only a checkout or a project/local install for this folder starts a loadout.
 * `all`: a user-scope install counts too, so every folder of the account starts on one. An install record alone
 * never widens it: Claude Code can plant a user-scope copy on its own.
 * @returns {{ value: 'installed-here'|'all', source: string }}
 */
export function launchSetting(env = process.env, home = homedir()) {
  const file = join(home, '.config', 'fleet', 'config.json')
  let loadouts
  try {
    loadouts = JSON.parse(readFileSync(file, 'utf8'))?.loadouts
  } catch {
    return { value: 'installed-here', source: 'default' }
  }
  const def = join(home, '.claude')
  const dir = env.CLAUDE_CONFIG_DIR ? expandHome(env.CLAUDE_CONFIG_DIR, home) : def
  let raw
  let where
  if (dir === def) {
    raw = loadouts?.launch
    where = 'loadouts.launch'
  } else {
    const hit = Object.entries(loadouts?.accounts ?? {}).find(([k]) => expandHome(k, home) === dir)
    raw = hit?.[1]?.launch
    where = hit ? `loadouts.accounts["${hit[0]}"].launch` : null
  }
  if (raw === undefined) return { value: 'installed-here', source: 'default' }
  if (!LAUNCH.includes(raw)) return { value: 'installed-here', source: `default; ${where} "${raw}" is not ${LAUNCH.join(' or ')}` }
  return { value: raw, source: where }
}

/**
 * The newest fleet@<any marketplace> install record for this folder on this Claude account, or null: a project/local
 * install whose project is `cwd` or a folder above it, or (only with `launch` "all") a user-scope install. Another
 * folder's install never counts (it would start a loadout in a repo that has not turned fleet on).
 */
export function installedFleetEntry(env = process.env, home = homedir(), cwd = process.cwd(), launch = launchSetting(env, home).value) {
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
    .flatMap(([, list]) => (Array.isArray(list) ? list : [list]))
    .filter((e) => e?.installPath && existsSync(join(e.installPath, ENTRY)))
  const pick = (list) => list.sort(newer)[0] ?? null
  const here = pick(entries.filter((e) => e.projectPath && inside(cwd, e.projectPath)))
  const user = pick(entries.filter((e) => !e.projectPath && (e.scope === 'user' || e.scope === undefined)))
  if (launch === 'all') return pick([here, user].filter(Boolean))
  return here
}

/** The install path of installedFleetEntry, or null. */
export function installedFleet(env = process.env, home = homedir(), cwd = process.cwd(), launch) {
  return installedFleetEntry(env, home, cwd, launch)?.installPath ?? null
}

/** One line for `doctor` and `setup status`: which fleet the launcher would use here, and why (#313). */
export function launcherLine({ cwd = process.cwd(), env = process.env, home = homedir() } = {}) {
  const launch = launchSetting(env, home)
  const tail = `launch: ${launch.value} (${launch.source})`
  const co = checkoutFleet(cwd)
  if (co) return `launcher here: ${co} (checkout) · ${tail}`
  const e = installedFleetEntry(env, home, cwd, launch.value)
  if (e) return `launcher here: ${e.installPath} (${e.projectPath ? `${e.scope ?? 'project'} install for ${e.projectPath}` : 'user-scope install'}) · ${tail}`
  const ignored = launch.value !== 'all' && installedFleetEntry(env, home, cwd, 'all')
  return `launcher here: plain claude (no checkout, no fleet installed for this folder${ignored ? '; a user-scope install is ignored' : ''}) · ${tail}`
}

/** Where fleet is for this call: { root, from } or null. */
export function findFleet({ cwd = process.cwd(), env = process.env, home = homedir() } = {}) {
  const co = checkoutFleet(cwd)
  if (co) return { root: co, from: 'checkout' }
  const inst = installedFleet(env, home, cwd)
  return inst ? { root: inst, from: 'installed' } : null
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
export async function main(argv, ctx = {}) {
  const env = ctx.env ?? process.env
  const err = ctx.err ?? ((s) => process.stderr.write(`${s}\n`))
  const emit = /^--emit=(sh|fish)$/.exec(argv[0] ?? '')?.[1]
  const args = emit ? argv.slice(argv[1] === '--' ? 2 : 1) : argv
  const write = ctx.write ?? ((s) => process.stdout.write(s))
  // In emit mode "spawning" claude means printing its env and args for the shell's kept claude function.
  const spawn = emit
    ? (_cmd, a, e) => (write(emitFor(emit, env, e ?? env, a)), 0)
    : (ctx.spawn ?? plainSpawn)
  const plain = (why) => {
    if (why) err(`fleet-claude: ${why}; starting ${emit ? 'your claude function without the loadout' : 'plain claude'}`)
    return emit ? 0 : spawn('claude', args, env)
  }
  if (env.FLEET_LAUNCHER === 'off' || PASS.has(args[0])) return plain(null)
  const fleet = findFleet({ cwd: ctx.cwd, env, home: ctx.home })
  if (!fleet) return plain('fleet not found (no checkout here, no fleet installed for this folder)')
  let mod
  try {
    mod = await (
      ctx.load ?? ((root) => import(pathToFileURL(realpathSync(join(root, ENTRY))).href))
    )(fleet.root)
  } catch (e) {
    return plain(`can't load fleet's loadout (${e.message.split('\n')[0]})`)
  }
  let launched = null
  const errors = []
  const status = await mod.main(['exec', '--', 'claude', ...args], {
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
  return plain(`loadout failed before launch (exit ${status})`)
}

const self = process.argv[1] ? pathToFileURL(realpathSync(process.argv[1])).href : ''
if (import.meta.url === self) process.exitCode = await main(process.argv.slice(2))
