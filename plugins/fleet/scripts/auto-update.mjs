#!/usr/bin/env node
/**
 * SessionStart: keep this account's fleet, guard and extras (and Codex's) on the newest release without anyone running
 * fleet-update. At most once every 6 hours per Claude config folder, on a session's `startup`, it starts
 * `fleet-update --keep --yes --config-dir <this account>` in the background (detached, never blocks the session) and
 * logs to `<state>/fleet/auto-update/<account>.log`. New sessions then load the new versions; a running one keeps its
 * own until it restarts (the footer marks it `v<old> ↑<new>`). Per-folder copies move with it (#473).
 *
 * Prints nothing, except one line when the previous background run failed.
 *
 * Off when: FLEET_AUTO_UPDATE is 0/off/false, the repo's fleet.config.json has "autoUpdate": false, CI or a Claude Code
 * cloud session (CLAUDE_CODE_REMOTE), or this fleet copy is not an installed one (a plugin folder loaded by path).
 *
 *   node auto-update.mjs     reads the hook input (JSON) on stdin
 */
import { spawn } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isMain } from './lib/is-main.mjs'

export const EVERY_MS = 6 * 60 * 60 * 1000
const LOCK_STALE_MS = 30 * 60 * 1000
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

export function stateDir(env = process.env, home = homedir()) {
  return join(env.XDG_STATE_HOME || join(home, '.local', 'state'), 'fleet', 'auto-update')
}

/** A file-name-safe key for a Claude config folder. */
export const accountKey = (dir) => dir.replace(/^\/+/, '').replace(/[^\w.-]+/g, '_')

/** The repo's `"autoUpdate": false`, read from the nearest fleet.config.json above cwd. */
function repoOff(cwd) {
  let d = resolve(cwd)
  for (;;) {
    const f = join(d, 'fleet.config.json')
    if (existsSync(f)) {
      try {
        return JSON.parse(readFileSync(f, 'utf8')).autoUpdate === false
      } catch {
        return false
      }
    }
    const up = dirname(d)
    if (up === d) return false
    d = up
  }
}

/**
 * Decide and, unless off or too soon, start the background update. Returns { started, line, reason }.
 * @param {{ source?: string, cwd?: string }} input
 */
export function autoUpdate(input = {}, { env = process.env, home = homedir(), now = Date.now(), root = ROOT, start = startDetached } = {}) {
  const res = { started: false, line: '', reason: '' }
  if (input.source && input.source !== 'startup') return { ...res, reason: 'not startup' }
  if (/^(0|off|false|no)$/i.test(env.FLEET_AUTO_UPDATE ?? '')) return { ...res, reason: 'off (FLEET_AUTO_UPDATE)' }
  if (env.CI || env.CLAUDE_CODE_REMOTE) return { ...res, reason: 'off (CI or cloud)' }
  if (!root.split('/').includes('cache')) return { ...res, reason: 'off (not an installed copy)' }
  if (repoOff(input.cwd || process.cwd())) return { ...res, reason: 'off (fleet.config.json autoUpdate: false)' }

  const configDir = env.CLAUDE_CONFIG_DIR || join(home, '.claude')
  const dir = stateDir(env, home)
  const key = accountKey(configDir)
  const stamp = join(dir, `${key}.json`)
  const log = join(dir, `${key}.log`)
  let last = null
  try {
    last = JSON.parse(readFileSync(stamp, 'utf8'))
  } catch {}
  if (last?.failed) res.line = `Fleet: the last automatic plugin update failed (log: ${log}); run \`fleet-update --keep\` and tell the person what it says.`
  if (last?.at && now - last.at < EVERY_MS) return { ...res, reason: 'checked recently' }

  mkdirSync(dir, { recursive: true })
  // One run at a time on this machine (Codex's install is shared by every account).
  const lock = join(dir, 'running.lock')
  try {
    if (existsSync(lock) && now - statSync(lock).mtimeMs > LOCK_STALE_MS) unlinkSync(lock)
    closeSync(openSync(lock, 'wx'))
  } catch {
    return { ...res, reason: 'another update is running' }
  }
  writeFileSync(stamp, `${JSON.stringify({ at: now, configDir })}\n`)
  start({ root, configDir, stamp, log, lock, now })
  return { ...res, started: true, reason: 'started' }
}

/** Run fleet-update detached; a tiny wrapper records the result in the stamp and frees the lock. */
function startDetached({ root, configDir, stamp, log, lock, now }) {
  const script = `
const { spawnSync } = require('node:child_process'); const fs = require('node:fs')
const r = spawnSync(process.execPath, [${JSON.stringify(join(root, 'scripts', 'update.mjs'))}, '--keep', '--yes', '--config-dir', ${JSON.stringify(configDir)}], { encoding: 'utf8', timeout: 20 * 60 * 1000 })
fs.writeFileSync(${JSON.stringify(log)}, new Date().toISOString() + '\\n' + (r.stdout || '') + (r.stderr || ''))
fs.writeFileSync(${JSON.stringify(stamp)}, JSON.stringify({ at: ${now}, configDir: ${JSON.stringify(configDir)}, failed: r.status !== 0 }) + '\\n')
try { fs.unlinkSync(${JSON.stringify(lock)}) } catch {}
`
  const child = spawn(process.execPath, ['-e', script], { detached: true, stdio: 'ignore' })
  child.unref()
}

if (isMain(import.meta.url)) {
  try {
    let input = {}
    try {
      input = JSON.parse(readFileSync(0, 'utf8') || '{}')
    } catch {}
    const r = autoUpdate(input)
    if (r.line) console.log(r.line)
  } catch {}
}
