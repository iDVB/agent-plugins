#!/usr/bin/env node
/**
 * fleet usage collector: a wrapper around the Claude Code status line.
 *
 * Claude Code runs the status line inside the session and hands it JSON on stdin (`session_id`, `cwd`,
 * `transcript_path`, and `rate_limits` once the session has had an API response). That is the one place
 * that knows for certain which account a session runs under, so this script writes it down:
 *
 *   session/<session id>.json   this session runs under config dir D, in Herdr pane P
 *   acct/<key>.json             D's 5h and weekly windows, merged with what other sessions on D saw
 *   acct/<key>.tokens.json      for a seat with no such windows: token counts, by a detached tokens.mjs
 *
 * and, inside Herdr, tells Herdr the pane's account and numbers (`$account`, `$usage` for a sidebar row), only
 * when they changed and without waiting for it;
 *
 * then runs the status line it wraps (kept per account in the runtime manifest) with the same stdin, its
 * output passed through untouched except for one thing: in a session started with a loadout, ` | lo:<layers>`
 * goes on the end of its first line (`"statusLine": { "loadout": false }` in accounts.json turns that off).
 * With nothing to wrap it prints a one-line default.
 *
 * It reads no credential and makes no network call, and it only ever writes under its own account's key.
 * A failure to record never costs the status line a paint.
 */
import { execFileSync, spawn } from 'node:child_process'
import { realpathSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  accountKey,
  accountLine,
  accountView,
  configDirOf,
  findHerdr,
  homeOf,
  isSessionId,
  isWindow,
  labelFromDir,
  loadConfig,
  manifestFile,
  noteTold,
  paneReports,
  paneTokens,
  paths,
  publishLimits,
  readJson,
  readSession,
  writeSession,
} from './lib.mjs'
import { maybeRefresh } from './tokens.mjs'

/** When the session last heard from the API: its transcript's last write, never later than now. */
function seenAt(input, now) {
  try {
    const at = statSync(input.transcript_path).mtimeMs
    return Number.isFinite(at) ? Math.min(at, now) : now
  } catch {
    return now
  }
}

/** Write what this render knows. Returns the account it belongs to. */
export function record(input, { env = process.env, now = Date.now() } = {}) {
  const p = paths(env)
  const configDir = configDirOf(env)
  const key = accountKey(configDir, p.home)
  if (input && typeof input === 'object') {
    // the folder the session was started in: what its transcripts are filed under, and where its pane sits
    const cwd = input.workspace?.project_dir || input.workspace?.current_dir || input.cwd
    writeSession({ state: p.state, id: input.session_id, key, configDir, pane: env.HERDR_PANE_ID || null, cwd: typeof cwd === 'string' ? cwd : null, now })
    publishLimits({ state: p.state, key, configDir, rateLimits: input.rate_limits, at: seenAt(input, now), now })
    // a seat with no 5h or weekly window anywhere: have its tokens counted from its transcripts instead
    const rl = input.rate_limits
    if (isSessionId(input.session_id) && !isWindow(rl?.five_hour) && !isWindow(rl?.seven_day)) {
      const view = accountView(p.state, key, now)
      if (!view.five && !view.week) maybeRefresh({ env, state: p.state, key, now })
    }
  }
  return { key, configDir, state: p.state }
}

/** The line printed when there is no status line to wrap: this account's usage, as the footer shows it. */
export function defaultLine({ key, configDir, state }, { env = process.env, now = Date.now() } = {}) {
  const config = loadConfig(env)
  const account = config.accounts.find((a) => a.key === key) ?? { key, label: labelFromDir(configDir) }
  return accountLine(account, { state, now, staleMs: config.footer.staleAfterMinutes * 60_000 })
}

const DIM = '\x1b[2m'
const MAGENTA = '\x1b[35m'
const RESET = '\x1b[0m'

/**
 * The session's loadout as a status line segment (`lo:coordinator`, `lo:base,comms`), or '' without one.
 * The launcher sets FLEET_LOADOUT (layers joined by `+`) and FLEET_LOADOUT_ADD (`--add` extras, comma list).
 */
export function loadoutSegment(env = process.env) {
  const words = (v, sep) => (typeof v === 'string' ? v.split(sep).map((s) => s.trim()).filter(Boolean) : [])
  const parts = words(env.FLEET_LOADOUT, '+')
  if (!parts.length) return ''
  for (const a of words(env.FLEET_LOADOUT_ADD, ',')) if (!parts.includes(a)) parts.push(a)
  return `${DIM}lo:${RESET}${MAGENTA}${parts.join(',')}${RESET}`
}

const GREY = '\x1b[90m'
const YELLOW = '\x1b[33m'
const RED = '\x1b[31m'
const GREEN = '\x1b[32m'
const CYAN = '\x1b[36m'

/** Branch and change counts from one `git status`: { branch, changed, untracked }, or null outside a repo. */
export function gitState(cwd, run = (args) => execFileSync('git', args, { encoding: 'utf8', timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'] })) {
  if (!cwd) return null
  let out
  try {
    out = run(['-C', cwd, 'status', '--porcelain=v1', '--branch'])
  } catch {
    return null
  }
  let branch = null
  let changed = 0
  let untracked = 0
  for (const line of out.split('\n')) {
    if (line.startsWith('## ')) branch = line.slice(3).replace(/^No commits yet on /, '').split('...')[0].trim()
    else if (line.startsWith('??')) untracked++
    else if (line.trim()) changed++
  }
  return branch ? { branch, changed, untracked } : null
}

const ctxColor = (pct) => (pct >= 80 ? RED : pct >= 50 ? YELLOW : GREEN)

/**
 * fleet's own status line (`"statusLine": { "wrap": false }`): what belongs to this session only, since the
 * Herdr tab bar already carries the account's usage.
 *   branch:<b> | !N ?N                 (the loadout goes on the end of this line)
 *   [account | ]<model> ·<effort> | ctx:[██░░░░░░░░]NN%
 * The account is named only when it is not the default one, as in the tab bar.
 */
export function sessionLine(input, { account = null, defaultId = null, git = gitState } = {}) {
  const rows = []
  const cwd = input?.workspace?.current_dir || input?.cwd || null
  const g = git(cwd)
  if (g) {
    let row = `${DIM}branch:${RESET}${CYAN}${g.branch}${RESET}`
    const marks = []
    if (g.changed) marks.push(`${RED}!${RESET}${g.changed}`)
    if (g.untracked) marks.push(`${CYAN}?${RESET}${g.untracked}`)
    if (marks.length) row += `${DIM} | ${RESET}${marks.join(' ')}`
    rows.push(row)
  }
  const parts = []
  if (account && account.id !== defaultId) parts.push(`${YELLOW}${account.id}${RESET}`)
  const model = input?.model?.display_name || input?.model?.id || null
  const effort = typeof input?.effort?.level === 'string' ? input.effort.level : null
  if (model || effort) parts.push([model && `${MAGENTA}${model}${RESET}`, effort && `${DIM}·${RESET}${effort}`].filter(Boolean).join(' '))
  const cw = input?.context_window
  let pct = Number(cw?.used_percentage)
  if (!Number.isFinite(pct)) {
    const size = Number(cw?.context_window_size)
    const used = Number(cw?.current_usage ?? cw?.total_input_tokens)
    pct = size > 0 && used >= 0 ? (used / size) * 100 : NaN
  }
  if (Number.isFinite(pct)) {
    const p = Math.max(0, Math.min(100, Math.round(pct)))
    const full = Math.round(p / 10)
    parts.push(`${DIM}ctx:${RESET}[${ctxColor(p)}${'█'.repeat(full)}${DIM}${'░'.repeat(10 - full)}${RESET}]${ctxColor(p)}${p}%${RESET}`)
  }
  if (parts.length) rows.push(parts.join(`${DIM} | ${RESET}`))
  return rows.length ? `${rows.join('\n')}\n` : ''
}

const newer = (a, b) => {
  const pa = String(a).split('.').map(Number)
  const pb = String(b).split('.').map(Number)
  for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0)
  return false
}

/**
 * The fleet version for the footer's bottom-right corner: the one this session loaded (its agent record, written at
 * session start), else the one installed on the machine. Grey; yellow with `↑<installed>` when a newer one is
 * installed and the session needs a restart to load it. '' when neither is known.
 */
export function versionSegment(input, { env = process.env, installed = null, home = homeOf(env) } = {}) {
  let mine = null
  let rec = null
  if (isSessionId(input?.session_id)) {
    const dir = join(env.XDG_STATE_HOME || join(home, '.local', 'state'), 'fleet', 'agents')
    rec = readJson(join(dir, `${input.session_id.replace(/[^\w.-]/g, '_')}.json`))
    mine = rec?.fleet ?? null
  }
  // A record with no version was written by a fleet older than 0.43.5: this session is behind, not current (#476).
  if (rec && !mine && installed) return `${YELLOW}v<0.43.5 ↑${installed}${RESET}`
  const v = mine ?? installed
  if (!v) return ''
  if (mine && installed && newer(installed, mine)) return `${YELLOW}v${mine} ↑${installed}${RESET}`
  return `${GREY}v${v}${RESET}`
}

/** `out` with `segment` on the end of its last non-empty line; `out` itself when there is no segment. */
export function withTail(out, segment) {
  if (!segment) return out
  if (!out || !out.replace(/\x1b\[[0-9;]*m/g, '').trim()) return `${segment}\n`
  const lines = out.split('\n')
  let i = lines.length - 1
  while (i > 0 && !lines[i].replace(/\x1b\[[0-9;]*m/g, '').trim()) i--
  const cr = lines[i].endsWith('\r') ? '\r' : ''
  lines[i] = `${lines[i].replace(/\s+$/, '')}  ${segment}${cr}`
  return lines.join('\n')
}

/** `out` with `segment` on the end of its first line; `out` itself when there is no segment. */
export function withSegment(out, segment) {
  if (!segment) return out
  if (!out) return `${segment}\n`
  const nl = out.indexOf('\n')
  const end = nl === -1 ? out.length : nl > 0 && out[nl - 1] === '\r' ? nl - 1 : nl
  const first = out.slice(0, end)
  const sep = first.replace(/\x1b\[[0-9;]*m/g, '').trim() ? ` ${DIM}|${RESET} ` : ''
  return `${first.replace(/\s+$/, '')}${sep}${segment}${out.slice(end)}`
}

/** Start herdr and leave it: the status line never waits for the sidebar. */
function startDetached(herdr, args, env) {
  try {
    const child = spawn(herdr, args, { detached: true, stdio: 'ignore', env: { ...env, HOME: homeOf(env) } })
    child.on('error', () => {
      // Herdr is gone: the next change tries again
    })
    child.unref()
  } catch {
    // same
  }
}

/**
 * Inside Herdr, tell it this pane's account and numbers so a sidebar row can show them. Sent only when they
 * changed (or are about to expire there). Returns the herdr calls it started.
 */
export function reportPane(mine, input, { env = process.env, now = Date.now(), manifest = null, start = startDetached } = {}) {
  const pane = env.HERDR_PANE_ID
  if (!pane || !isSessionId(input?.session_id)) return []
  const herdr = findHerdr(env, manifest)
  if (!herdr) return []
  const config = loadConfig(env)
  const account = config.accounts.find((a) => a.key === mine.key) ?? { key: mine.key, label: labelFromDir(mine.configDir) }
  const staleMs = config.footer.staleAfterMinutes * 60_000
  const tokens = paneTokens(account, { state: mine.state, now, staleMs })
  // what Herdr was told lives in the session record: with no record there is no memory, and a pane that
  // cannot remember would call Herdr on every paint
  const rec = readSession(mine.state, input.session_id)
  if (!rec) return []
  const { calls, told } = paneReports(rec.told, { pane, tokens, now, usageTtlMs: staleMs })
  if (!told || !noteTold(mine.state, input.session_id, told)) return []
  for (const args of calls) start(herdr, args, env)
  return calls
}

/**
 * Run the wrapped status line with the same stdin. Resolves to its exit code, or null if it could not start.
 * With a segment to add, its output is caught and written once it ends, the segment on its first line;
 * without one it goes straight through.
 */
function runWrapped(command, raw, env, finish = null) {
  return new Promise((done) => {
    let child
    let out = ''
    try {
      child = spawn('/bin/sh', ['-c', command], { stdio: ['pipe', finish ? 'pipe' : 'inherit', 'inherit'], env: { ...env, FLEET_USAGE_WRAPPED: '1' } })
    } catch {
      return done(null)
    }
    if (finish) {
      child.stdout.setEncoding('utf8')
      child.stdout.on('data', (chunk) => {
        out += chunk
      })
    }
    child.on('error', () => done(null))
    child.on('close', (code) => {
      if (finish) process.stdout.write(finish(out))
      done(code ?? 0)
    })
    child.stdin.on('error', () => {
      // the wrapped command did not read its input
    })
    child.stdin.end(raw)
  })
}

async function readStdin() {
  if (process.stdin.isTTY) return ''
  let raw = ''
  for await (const chunk of process.stdin) raw += chunk
  return raw
}

export async function main(env = process.env) {
  const raw = await readStdin()
  let input = null
  try {
    input = JSON.parse(raw)
  } catch {
    // not a status line call; still run what we wrap
  }
  const p = paths(env)
  const key = accountKey(configDirOf(env), p.home)
  const manifest = readJson(manifestFile(p.runtime))
  let own = false
  try {
    own = loadConfig(env).statusLine.wrap === false
  } catch {
    // wrap as before
  }
  const wrapped = own ? null : manifest?.wrapped?.[key]
  let segment = ''
  try {
    if (loadConfig(env).statusLine.loadout) segment = loadoutSegment(env)
  } catch {
    // no segment then
  }
  let version = ''
  try {
    if (loadConfig(env).statusLine.version) version = versionSegment(input, { env, installed: manifest?.version ?? null })
  } catch {
    // no version then
  }
  const finish = segment || version ? (out) => withTail(withSegment(out, segment), version) : null
  // FLEET_USAGE_WRAPPED: we are already inside a wrapped command, so wrapping again would loop
  const running = typeof wrapped === 'string' && wrapped.trim() && !env.FLEET_USAGE_WRAPPED ? runWrapped(wrapped, raw, env, finish) : null

  let mine = null
  try {
    mine = record(input, { env })
    reportPane(mine, input, { env, manifest })
  } catch {
    // recording is best effort
  }

  const code = running ? await running : null
  if (code !== null) return code
  try {
    if (own) {
      const config = loadConfig(env)
      const account = mine ? (config.accounts.find((a) => a.key === mine.key) ?? null) : null
      process.stdout.write(withTail(withSegment(sessionLine(input, { account, defaultId: config.default }), segment), version))
    } else if (mine) process.stdout.write(withTail(withSegment(defaultLine(mine, { env }), segment), version))
  } catch {
    // an empty status line is better than an error in it
  }
  return 0
}

/** Started as a script? Real paths, so a symlinked plugins folder still runs main (#382). Inline: the runtime copy stands alone. */
const isMain = () => {
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (isMain()) {
  main().then(
    (code) => {
      process.exitCode = code
    },
    () => {
      process.exitCode = 0
    },
  )
}
