#!/usr/bin/env node
/**
 * seat — one coordinator seat per Herdr workspace, remembered across restarts.
 *
 * The seat lives in `<state>/fleet/seats.json` (`$XDG_STATE_HOME`, else `~/.local/state`), keyed by Herdr workspace
 * id: `{ tree, pane, name, flags, at }`. `tree` is the git root the seat was taken in (a workspace id seen again with
 * another tree, after a Herdr server restart, is a new seat); `pane` is the holder's Herdr pane; `name` its Herdr
 * agent name (the Stop hook in pane-name.mjs keeps it current); `flags` the launch flags it took the seat with
 * (`--role coordinator`, or `--loadout coordinator+browser`), so a restart comes back on the same loadout.
 *
 * The launcher (bin/fleet-claude.mjs) asks `seatStart` before each start inside Herdr:
 * - A plain `claude` takes the seat when no live agent holds it (the holder's pane has no agent, or it is this pane),
 *   with the seat's flags and name. Otherwise it starts on the default.
 * - `-l <x>` takes it only when x is the coordinator role (`coordinator`, alone or first in a stack; `--role
 *   coordinator` too). Held by a live agent: it starts as coordinator without the seat, and says so.
 * - Any other start in the holder's pane frees the seat (the coordinator is gone from it).
 * - FLEET_ROLE already set (a worker's env), or outside Herdr: no seat logic. Herdr not answering in 2s: no seat
 *   logic, one stderr line.
 */
import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

import { isMain } from './lib/is-main.mjs'
import { splitName, treeRoot } from './loadout-resolve.mjs'

export const ROLE = 'coordinator'
export const HERDR_TIMEOUT_MS = 2000

/** Where the seats are stored. */
export function seatFile(env = process.env, home = homedir()) {
  return join(env.XDG_STATE_HOME || join(home, '.local', 'state'), 'fleet', 'seats.json')
}

export function readSeats(file) {
  try {
    const v = JSON.parse(readFileSync(file, 'utf8'))
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {}
  } catch {
    return {}
  }
}

/** Set (or with `rec` null, drop) one workspace's seat; written through a temp file so readers never see half. */
export function writeSeat(file, ws, rec) {
  const all = readSeats(file)
  if (rec) all[ws] = rec
  else delete all[ws]
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, `${JSON.stringify(all, null, 2)}\n`)
  renameSync(tmp, file)
}

/** `herdr <args>` as parsed JSON, or null on any failure or after two seconds. */
export function herdrJson(args) {
  const r = spawnSync('herdr', args, { encoding: 'utf8', timeout: HERDR_TIMEOUT_MS })
  if (r.status !== 0) return null
  try {
    return JSON.parse(r.stdout)
  } catch {
    return null
  }
}

/** The role named by launch flags (`--role R`, or `--loadout X` whose first part is R): 'coordinator' or null. */
export function flagsRole(flags) {
  let role = null
  for (let i = 0; i < flags.length; i += 2) {
    if (flags[i] === '--role' && flags[i + 1] === ROLE) role = ROLE
    if (flags[i] === '--loadout' && splitName(flags[i + 1]).main === ROLE) role = ROLE
  }
  return role
}

/** The `--loadout`/`--role` pairs of launch flags (they come in [flag, value] pairs from the launcher). */
export function namingFlags(flags) {
  const out = []
  for (let i = 0; i + 1 < flags.length; i += 2) if (flags[i] === '--loadout' || flags[i] === '--role') out.push(flags[i], flags[i + 1])
  return out
}

const cmdName = (flags) => {
  const l = flags[flags.indexOf('--loadout') + 1]
  return flags.includes('--loadout') ? l : ROLE
}

/**
 * Decide this start's seat. Returns { flags, name, took, freed, ws, note }: `flags` the launch flags to use, `name`
 * the Herdr name the session should have (the seat's, when it takes the seat with one), `freed` true when this start
 * left the holder's pane for another loadout (its old name is the coordinator's, not this one's), `note` one stderr
 * line or null.
 * @param {{ env: object, cwd: string, home?: string, flags: string[], herdr?: (args: string[]) => object|null,
 *   now?: () => number }} o
 */
export function seatStart({ env, cwd, home = homedir(), flags, herdr = herdrJson, now = Date.now }) {
  const me = env.HERDR_PANE_ID
  const out = { flags, name: null, took: false, freed: false, ws: null, note: null }
  if (env.HERDR_ENV !== '1' || !me || env.FLEET_ROLE) return out
  const ws = herdr(['pane', 'get', me])?.result?.pane?.workspace_id
  const agents = ws ? herdr(['agent', 'list'])?.result?.agents : null
  if (!ws || !Array.isArray(agents)) {
    out.note = 'fleet-claude: Herdr did not answer in 2s; no coordinator seat for this start'
    return out
  }
  out.ws = ws
  const file = seatFile(env, home)
  const tree = treeRoot(cwd) ?? cwd
  let seat = readSeats(file)[ws] ?? null
  if (seat && seat.tree !== tree) seat = null
  const held = !!seat?.pane && seat.pane !== me && agents.some((a) => a.pane_id === seat.pane)
  // --add/--trim alone still count as a plain start: they stack on whatever loadout it gets.
  const plain = namingFlags(flags).length === 0
  const asCoordinator = plain || flagsRole(flags) === ROLE
  if (!asCoordinator) {
    // Another loadout in the holder's pane: the coordinator has left it.
    if (seat?.pane === me) {
      writeSeat(file, ws, { ...seat, pane: null, at: new Date(now()).toISOString() })
      out.freed = true
    }
    return out
  }
  if (held) {
    if (!plain) out.note = `fleet-claude: ${seat.name ?? 'another agent'} (pane ${seat.pane}) holds this workspace's coordinator seat; starting as ${cmdName(flags)} without it`
    return out
  }
  const kept = Array.isArray(seat?.flags) ? namingFlags(seat.flags) : []
  const use = plain ? [...(kept.length ? kept : ['--role', ROLE]), ...flags] : flags
  const name = seat?.name ?? null
  writeSeat(file, ws, { tree, pane: me, name, flags: use, at: new Date(now()).toISOString() })
  Object.assign(out, { flags: use, name, took: true })
  if (plain)
    out.note = `fleet-claude: this Herdr workspace's coordinator seat is free; starting as ${name ? `${name}, ` : ''}${cmdName(use)} (claude -l base for the default)`
  return out
}

/**
 * The Stop hook's half (pane-name.mjs): when `pane` holds its workspace's seat and Herdr shows it named, keep the
 * seat's name current. Returns true when it wrote.
 */
export function noteSeatName({ env = process.env, home = homedir(), ws, pane, name, now = Date.now }) {
  if (!ws || !pane || !name) return false
  const file = seatFile(env, home)
  const seat = readSeats(file)[ws]
  if (!seat || seat.pane !== pane || seat.name === name) return false
  writeSeat(file, ws, { ...seat, name, at: new Date(now()).toISOString() })
  return true
}

/**
 * Give a pane the seat of its workspace, for a tool that starts the coordinator itself (herdr-wt's first agent in a
 * new tree). Returns 'claimed' | 'held' (a live agent in another pane holds it) | 'outside' | 'no-herdr'.
 */
export function claimSeat({ env = process.env, home = homedir(), pane, cwd, name = null, flags = ['--role', ROLE], herdr = herdrJson, now = Date.now }) {
  if (!pane) return 'outside'
  const ws = herdr(['pane', 'get', pane])?.result?.pane?.workspace_id
  const agents = ws ? herdr(['agent', 'list'])?.result?.agents : null
  if (!ws || !Array.isArray(agents)) return 'no-herdr'
  const file = seatFile(env, home)
  const tree = treeRoot(cwd) ?? cwd
  const seat = readSeats(file)[ws]
  if (seat && seat.tree === tree && seat.pane && seat.pane !== pane && agents.some((a) => a.pane_id === seat.pane)) return 'held'
  writeSeat(file, ws, { tree, pane, name: name || null, flags, at: new Date(now()).toISOString() })
  return 'claimed'
}

/** CLI: `seat.mjs claim --pane <id> --cwd <tree> [--name <n>] [--loadout <x>]`; prints the result, always exits 0. */
async function cli(argv) {
  const [cmd, ...rest] = argv
  const opt = (k) => {
    const i = rest.indexOf(k)
    return i >= 0 ? rest[i + 1] : undefined
  }
  if (cmd !== 'claim') {
    process.stderr.write('usage: seat.mjs claim --pane <id> --cwd <tree> [--name <name>] [--loadout <x>]\n')
    return
  }
  const lo = opt('--loadout')
  process.stdout.write(`${claimSeat({ pane: opt('--pane'), cwd: opt('--cwd') ?? process.cwd(), name: opt('--name'), flags: lo ? ['--loadout', lo] : ['--role', ROLE] })}\n`)
}

if (isMain(import.meta.url)) await cli(process.argv.slice(2)).catch(() => {})
