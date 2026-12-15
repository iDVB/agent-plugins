#!/usr/bin/env node
/**
 * pane-name (#368): a session restarted in the same Herdr pane (`/exit`, then `claude -c` or `codex resume`) gets its
 * Herdr agent name back. Herdr clears a pane's agent name when the agent exits, so without this `fleet-msg send <name>`
 * and replies to that agent fail until someone renames the pane by hand.
 *
 *   node pane-name.mjs session   SessionStart: restore now, or (the agent not detected yet) start `wait` detached
 *   node pane-name.mjs stop      Stop (after each turn): remember the pane's name, or restore it
 *   node pane-name.mjs wait      poll until Herdr sees this pane's agent (≤ WAIT_MS), then restore
 *
 * Remember: when this pane's agent has a name, it is saved in `<tree>/.fleet/names/<pane id>.json` with the folder,
 * and, when the pane holds its workspace's coordinator seat, as the seat's name (seat.mjs).
 * Restore: when this pane's agent has no name, FLEET_AGENT_NAME (the name it was started with: `--name`, which the
 * launcher fills from the workspace's coordinator seat or this pane's record) else the saved name for this pane and
 * folder is re-applied with `herdr agent rename <pane> <name>`, unless another live agent
 * holds it. Pane ids are not reused within a Herdr server; the folder check keeps a stale record from a restarted
 * server off an unrelated pane. Silent: prints nothing, never fails the session. Only inside Herdr (HERDR_PANE_ID).
 */
import { execFileSync, spawn } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

import { treeRoot } from './loadout-resolve.mjs'
import { isMain } from './lib/is-main.mjs'
import { noteSeatName } from './seat.mjs'

export const NAME = /^[a-z][a-z0-9_-]{0,31}$/
export const WAIT_MS = 60000
const STEP_MS = 2000

const runDefault = (cmd, args) =>
  execFileSync(cmd, args, { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] })

/** `.fleet/names/<pane>.json` under the tree that holds `cwd` (the folder itself outside a git tree). */
export function recordPath(cwd, pane) {
  return join(treeRoot(cwd) ?? cwd, '.fleet', 'names', `${String(pane).replace(/[^A-Za-z0-9_-]/g, '_')}.json`)
}

export function readName(cwd, pane) {
  try {
    const r = JSON.parse(readFileSync(recordPath(cwd, pane), 'utf8'))
    return r && r.pane === pane && r.cwd === cwd && NAME.test(r.name ?? '') ? r : null
  } catch {
    return null
  }
}

function saveName(cwd, pane, name, now) {
  const file = recordPath(cwd, pane)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, `${JSON.stringify({ name, pane, cwd, at: new Date(now()).toISOString() })}\n`)
}

function agents(run) {
  const list = JSON.parse(run('herdr', ['agent', 'list']))?.result?.agents
  return Array.isArray(list) ? list : []
}

/**
 * One pass. Returns what happened: 'outside' | 'unseen' (no agent in this pane yet) | 'saved' | 'kept' |
 * 'restored:<name>' | 'taken:<name>' (another live agent holds it) | 'none' (nothing to restore) | 'error'.
 */
export function syncOnce({ env = process.env, run = runDefault, now = Date.now, home = homedir() } = {}) {
  const pane = env.HERDR_PANE_ID
  if (!pane) return 'outside'
  let list
  try {
    list = agents(run)
  } catch {
    return 'error'
  }
  const me = list.find((a) => a.pane_id === pane)
  if (!me) return 'unseen'
  const cwd = me.cwd || process.cwd()
  if (me.name) {
    // The workspace's coordinator seat follows its holder's name (seat.mjs), so a restart anywhere gets it back.
    try {
      noteSeatName({ env, home, ws: me.workspace_id, pane, name: me.name, now })
    } catch {}
    if (readName(cwd, pane)?.name === me.name) return 'kept'
    try {
      saveName(cwd, pane, me.name, now)
    } catch {
      return 'error'
    }
    return 'saved'
  }
  // The name this session was started with (--name, which the launcher fills from the seat or this pane's record)
  // wins over an older record for the pane.
  const want = (NAME.test(env.FLEET_AGENT_NAME ?? '') ? env.FLEET_AGENT_NAME : null) ?? readName(cwd, pane)?.name
  if (!want) return 'none'
  if (list.some((a) => a.name === want && a.pane_id !== pane)) return `taken:${want}`
  try {
    run('herdr', ['agent', 'rename', pane, want])
  } catch {
    return 'error'
  }
  return `restored:${want}`
}

const pause = (ms) => new Promise((r) => setTimeout(r, ms))

/** Poll until this pane's agent shows up in Herdr, then sync once. */
export async function waitAndSync({ env = process.env, run = runDefault, now = Date.now, sleep = pause, maxMs = WAIT_MS } = {}) {
  const end = now() + maxMs
  for (;;) {
    const r = syncOnce({ env, run, now })
    if (r !== 'unseen' && r !== 'error') return r
    if (now() >= end) return r
    await sleep(STEP_MS)
  }
}

/** Start `wait` in the background, detached, so SessionStart returns at once. */
function detachWait(env) {
  const child = spawn(process.execPath, [new URL(import.meta.url).pathname, 'wait'], { detached: true, stdio: 'ignore', env })
  child.unref()
}

/** Hook entry. deps: run, now, sleep, detach(env). */
export async function main(mode, { env = process.env, run, now, sleep, detach = detachWait } = {}) {
  if (!env.HERDR_PANE_ID) return 'outside'
  if (mode === 'wait') return waitAndSync({ env, run, now, sleep })
  const r = syncOnce({ env, run, now })
  if (mode === 'session' && r === 'unseen') {
    try {
      detach(env)
    } catch {}
    return 'waiting'
  }
  return r
}

if (isMain(import.meta.url)) {
  try {
    await main(process.argv[2])
  } catch {}
}
