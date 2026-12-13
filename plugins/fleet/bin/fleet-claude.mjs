#!/usr/bin/env node
/**
 * fleet-claude — start Claude Code on the resolved fleet loadout, from a path that never changes (#256).
 *
 * `/fleet:loadout setup` copies this file to a stable place and points a `claude()` shell function at it. At call
 * time it finds fleet (the checkout when run inside one, else the newest fleet@<marketplace> in Claude Code's
 * installed_plugins.json) and runs its `loadout exec -- claude "$@"`. It never fails closed: if fleet can't be found
 * or the loadout errors before launch, it starts plain `claude` with a one-line warning.
 *
 * Self-contained on purpose (only node: imports): the copy outlives plugin versions.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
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

/** The newest installed fleet@<any marketplace> whose installPath still has the loadout script, or null. */
export function installedFleet(env = process.env, home = homedir()) {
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
    .sort(newer)
  return entries[0]?.installPath ?? null
}

/** Where fleet is for this call: { root, from } or null. */
export function findFleet({ cwd = process.cwd(), env = process.env, home = homedir() } = {}) {
  const co = checkoutFleet(cwd)
  if (co) return { root: co, from: 'checkout' }
  const inst = installedFleet(env, home)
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

/**
 * Run claude on the loadout. ctx: { cwd, env, home, spawn(cmd, args, env) → status, err(line), load(root) → module }.
 * Returns the exit status.
 */
export async function main(args, ctx = {}) {
  const env = ctx.env ?? process.env
  const spawn = ctx.spawn ?? plainSpawn
  const err = ctx.err ?? ((s) => process.stderr.write(`${s}\n`))
  const plain = (why) => {
    if (why) err(`fleet-claude: ${why}; starting plain claude`)
    return spawn('claude', args, env)
  }
  if (env.FLEET_LAUNCHER === 'off' || PASS.has(args[0])) return plain(null)
  const fleet = findFleet({ cwd: ctx.cwd, env, home: ctx.home })
  if (!fleet) return plain('fleet not found (no checkout here, no fleet in installed_plugins.json)')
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
