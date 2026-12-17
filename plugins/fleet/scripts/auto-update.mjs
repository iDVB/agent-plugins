#!/usr/bin/env node
/**
 * SessionStart: keep this account's fleet, guard and extras (and Codex's) on the newest release without anyone running
 * fleet-update. At most once every 6 hours per Claude config folder, on a session's `startup`, it starts
 * `fleet-update --keep --yes --config-dir <this account>` in the background (detached, never blocks the session) and
 * logs to `<state>/fleet/auto-update/<account>.log`. New sessions then load the new versions; a running one keeps its
 * own until it restarts (the footer marks it `v<old> ↑<new>`). Per-folder copies move with it (#473).
 *
 * Before a launch (#483): `launchUpdate`, called by `loadout exec`, checks for a newer release and updates before the
 * session starts, so one restart is enough; a session it checked (FLEET_LAUNCH_CHECKED) skips the background run.
 *
 * Prints nothing, except one line when the previous background run failed, and one per plugin this session loaded
 * older than the installed copy (a resume can keep its versions, #378).
 *
 * Off when: FLEET_AUTO_UPDATE is 0/off/false, the repo's fleet.config.json has "autoUpdate": false, CI or a Claude Code
 * cloud session (CLAUDE_CODE_REMOTE), or this fleet copy is not an installed one (a plugin folder loaded by path).
 *
 *   node auto-update.mjs     reads the hook input (JSON) on stdin
 */
import { spawn, spawnSync } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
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
  const off = offReason(env, root, input.cwd || process.cwd())
  if (off) return { ...res, reason: `off (${off})` }
  // #483: the launcher checked just before this session started
  if (env.FLEET_LAUNCH_CHECKED) return { ...res, reason: 'checked at launch' }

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
    for (const l of await loadedBehind()) console.log(l)
  } catch {}
}

/**
 * #483 (and #378): after a launch that updated, say so in the session when it still loaded an older copy than the
 * one installed (a resume can keep the versions it started with). This fleet copy is the loaded one; the others come
 * from PATH, where Claude Code puts each loaded plugin's bin. Installed copies only; [] when all match.
 */
export async function loadedBehind({ env = process.env, root = ROOT } = {}) {
  if (!root.split('/').includes('cache')) return []
  try {
    const { loadedSkewLines } = await import(pathToFileURL(join(root, 'bin', 'fleet-claude.mjs')).href)
    return loadedSkewLines({ env: { ...env, PATH: `${join(root, 'bin')}:${env.PATH ?? ''}` } }).map((l) => `Fleet: ${l}. Tell the person.`)
  } catch {
    return []
  }
}

// ---------- before a launch (#483) ----------
// One restart is enough: `loadout exec` (every launcher start, resumes, `loadout restart`, `loadout add`) checks for a
// newer release BEFORE it starts Claude or Codex, and updates first when there is one, so the session it starts
// loads it. Short timeouts: offline or slow launches with what is installed and says so in one line. The same
// opt-outs as the background check, which stays for sessions started without the launcher.

const CHECK_MS = 5000
const UPDATE_MS = 120000
const LOCK_WAIT_MS = 60000

/** Why the automatic update is off here, or null. Shared by the background check and the launch check. */
export function offReason(env, root, cwd) {
  if (/^(0|off|false|no)$/i.test(env.FLEET_AUTO_UPDATE ?? '')) return 'FLEET_AUTO_UPDATE'
  if (env.CI || env.CLAUDE_CODE_REMOTE) return 'CI or cloud'
  if (!root.split('/').includes('cache')) return 'not an installed copy'
  if (repoOff(cwd)) return 'fleet.config.json autoUpdate: false'
  return null
}

const sleepMs = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)

/**
 * Does the remote's default branch differ from the marketplace copy's HEAD? true / false, or null when it can't
 * tell (no git clone, offline, slow). Never prompts for credentials.
 */
export function remoteMoved(mroot, { run = spawnSync, env = process.env } = {}) {
  if (!mroot || !existsSync(join(mroot, '.git'))) return null
  const genv = { ...env, GIT_TERMINAL_PROMPT: '0', GIT_SSH_COMMAND: env.GIT_SSH_COMMAND || 'ssh -o BatchMode=yes -o ConnectTimeout=4' }
  const local = run('git', ['-C', mroot, 'rev-parse', 'HEAD'], { encoding: 'utf8', env: genv, timeout: CHECK_MS })
  const remote = run('git', ['-C', mroot, 'ls-remote', 'origin', 'HEAD'], { encoding: 'utf8', env: genv, timeout: CHECK_MS })
  if (local.status !== 0 || remote.status !== 0) return null
  const l = String(local.stdout).trim()
  const r = String(remote.stdout).split(/\s/)[0]
  if (!/^[0-9a-f]{40}$/.test(l) || !/^[0-9a-f]{40}$/.test(r)) return null
  return l !== r
}

/**
 * The pre-launch check. `harness` is 'claude' or 'codex'. Returns { lines, updated, env }: stderr lines for the
 * person (never the session's context), whether a plugin version changed, and env for the launch
 * (FLEET_LAUNCH_CHECKED, so the session's background check doesn't repeat it).
 */
export async function launchUpdate({ harness = 'claude', env = process.env, home = homedir(), cwd = process.cwd(), root = ROOT, run = spawnSync, now = Date.now, lockWaitMs = LOCK_WAIT_MS, updateModule, onLine } = {}) {
  const res = { lines: [], updated: false, env: { ...env, FLEET_LAUNCH_CHECKED: String(now()) } }
  // Each line goes out as it happens (onLine), so the person sees "updating…" while it runs.
  const say = (l) => {
    res.lines.push(l)
    onLine?.(l)
  }
  if (harness !== 'claude' && harness !== 'codex') return { ...res, env }
  if (offReason(env, root, cwd)) return { ...res, env }
  const u = updateModule ?? (await import('./update.mjs'))
  const market = u.ownMarketplace(root)
  if (!market) return res
  const configDir = env.CLAUDE_CONFIG_DIR || join(home, '.claude')
  const codexHome = u.codexDir(env, home)
  const read = () => (harness === 'claude' ? u.readClaude(configDir, market) : u.readCodex(codexHome, market))
  const plugins = harness === 'claude' ? u.PLUGINS : u.CODEX_PLUGINS
  /** behind: installed older than the local marketplace copy; moved: the default branch has a newer commit. */
  const need = () => {
    const s = read()
    if (!s.present) return { s, why: null }
    const behind = plugins.some((p) => {
      const offered = u.offeredVersion(s.root, p)
      return offered && s.user[p] !== undefined && u.cmpVersion(s.user[p], offered) < 0
    })
    if (behind) return { s, why: 'behind' }
    if (s.ref) return { s, why: null } // pinned to a tag: tags don't move
    const moved = remoteMoved(s.root, { run, env })
    if (moved === null && existsSync(join(s.root ?? '', '.git'))) return { s, why: null, offline: true }
    return { s, why: moved ? 'moved' : null }
  }
  let n = need()
  if (n.offline) say(`fleet: couldn't check for a plugin update (offline or slow); starting with what is installed`)
  if (!n.why) return res

  const dir = stateDir(env, home)
  mkdirSync(dir, { recursive: true })
  const lock = join(dir, 'running.lock')
  const deadline = now() + lockWaitMs
  for (;;) {
    try {
      if (existsSync(lock) && now() - statSync(lock).mtimeMs > LOCK_STALE_MS) unlinkSync(lock)
      closeSync(openSync(lock, 'wx'))
      break
    } catch {
      if (now() >= deadline) {
        say('fleet: another plugin update is still running; starting with what is installed')
        return res
      }
      sleepMs(500)
    }
  }
  const key = accountKey(configDir)
  const log = join(dir, `${key}.log`)
  try {
    // Another launch or the background run may have just done it while this one waited.
    n = need()
    if (!n.why) return res
    const before = n.s.user
    say(`fleet: a newer plugin release is out; updating before ${harness} starts (up to ${UPDATE_MS / 1000}s)…`)
    const args = [join(root, 'scripts', 'update.mjs'), '--keep', '--yes', ...(harness === 'claude' ? ['--config-dir', configDir, '--claude-only'] : ['--codex-only'])]
    const r = run(process.execPath, args, { encoding: 'utf8', env, timeout: UPDATE_MS })
    writeFileSync(log, `${new Date(now()).toISOString()} (before ${harness} started)\n${r.stdout || ''}${r.stderr || ''}`)
    const after = read().user
    const moved = plugins.filter((p) => after[p] !== before[p]).map((p) => `${p} ${before[p] ?? 'none'} → ${after[p] ?? 'none'}`)
    res.updated = moved.length > 0
    if (r.status !== 0) say(`fleet: the plugin update ${r.error ? 'timed out or did not run' : 'failed'} (log: ${log}); starting with what is installed${moved.length ? ` (${moved.join(', ')})` : ''}`)
    else say(moved.length ? `fleet: updated ${moved.join(', ')}` : 'fleet: no plugin version changed')
    if (harness === 'claude') writeFileSync(join(dir, `${key}.json`), `${JSON.stringify({ at: now(), configDir, failed: r.status !== 0 })}\n`)
    return res
  } finally {
    try {
      unlinkSync(lock)
    } catch {}
  }
}
