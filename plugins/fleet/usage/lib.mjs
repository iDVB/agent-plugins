/**
 * fleet usage: what the collector (collect.mjs), the Herdr footer segment (footer.mjs) and setup share.
 *
 * Record the account, don't predict it. Every Claude Code session knows its own config dir, so the collector
 * (a wrapper around the status line, running inside the session) writes "session S in pane P runs under
 * config dir D; its limits are X". The footer asks Herdr which pane has focus and looks that record up.
 * Nothing here parses a shell function, a shim or any other way of switching accounts.
 *
 * Rules for every script in this folder: no network, no credential (never the login token, the keychain or a
 * settings `env` block), never throw on a render path, and never read or write under another account's key.
 *
 *   config   ~/.config/fleet/accounts.json   per machine, written by `setup.mjs apply`
 *   state    ~/.local/state/fleet/usage/     acct/<key>.json, acct/<key>.tokens.json (tokens.mjs),
 *                                            session/<id>.json, seen/<key>.json (setup.mjs hook),
 *                                            last-line.txt
 *   runtime  ~/.local/share/fleet/usage/     script copies, launchers, manifest.json (what Herdr and each
 *                                            status line point at; the plugin's own path changes per version)
 *
 * <key> is the first 8 hex of sha256(config dir), the same for every account, so the collector needs no config.
 *
 * acct/<key>.json is `{ v, configDir, limits: { <window>: { used_percentage, resets_at, at } }, updatedAt }`:
 * the shape Claude Code sends the status line as `rate_limits` (resets_at in unix seconds) plus `at`, the
 * time in ms the reading was seen. Anything may write that file (a richer personal status line, say) as long
 * as it merges with `mergeLimits` instead of overwriting.
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { accessSync, constants, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, delimiter, dirname, join, resolve } from 'node:path'

/** Two readings whose reset times are this close describe one window (sources round differently). */
export const SAME_WINDOW_MS = 2 * 60_000
/** A reading with no reset time cannot expire, so it only counts while it is this fresh. */
export const NO_RESET_MAX_AGE_MS = 15 * 60_000
/** An unchanged record is rewritten at most this often, only to move its "seen" time forward. */
export const TOUCH_MS = 5 * 60_000
/** Session records older than this are deleted. */
export const SESSION_MAX_AGE_MS = 7 * 86_400_000
export const DEFAULT_FOOTER = { show: 'focused', staleAfterMinutes: 30 }
/** How long the footer waits for Herdr to name the focused pane. Herdr gives a tab bar segment 5 s in all. */
export const HERDR_TIMEOUT_MS = 1000

const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/
/** A session id that is safe as a file name. */
export const isSessionId = (id) => typeof id === 'string' && SESSION_ID.test(id)

// ---------- paths ----------

export const homeOf = (env = process.env) => env.HOME || homedir()

/** Where config, state and runtime live. The launchers pin all three, so every caller agrees. */
export function paths(env = process.env) {
  const home = homeOf(env)
  return {
    home,
    config: env.FLEET_ACCOUNTS_FILE || join(env.XDG_CONFIG_HOME || join(home, '.config'), 'fleet', 'accounts.json'),
    state: env.FLEET_USAGE_STATE_DIR || join(env.XDG_STATE_HOME || join(home, '.local', 'state'), 'fleet', 'usage'),
    runtime: env.FLEET_USAGE_RUNTIME_DIR || join(env.XDG_DATA_HOME || join(home, '.local', 'share'), 'fleet', 'usage'),
  }
}

export function expandHome(path, home = homedir()) {
  if (path === '~') return home
  return path.startsWith('~/') ? join(home, path.slice(2)) : path
}

export function tildify(path, home = homedir()) {
  if (path === home) return '~'
  return path.startsWith(home + '/') ? '~/' + path.slice(home.length + 1) : path
}

/** One spelling per config dir: absolute, symlinks resolved when the dir exists. */
export function normalizeDir(dir, home = homedir()) {
  const abs = resolve(expandHome(dir, home))
  try {
    return realpathSync(abs)
  } catch {
    return abs
  }
}

/** The config dir a process with this environment runs Claude Code under. */
export const configDirOf = (env = process.env) => normalizeDir(env.CLAUDE_CONFIG_DIR || join(homeOf(env), '.claude'), homeOf(env))

export const accountKey = (dir, home = homedir()) => createHash('sha256').update(normalizeDir(dir, home)).digest('hex').slice(0, 8)

export const acctFile = (state, key) => join(state, 'acct', `${key}.json`)
export const tokensFile = (state, key) => join(state, 'acct', `${key}.tokens.json`)
export const sessionFile = (state, id) => join(state, 'session', `${id}.json`)
export const lastLineFile = (state) => join(state, 'last-line.txt')
export const manifestFile = (runtime) => join(runtime, 'manifest.json')
/** What the SessionStart hook last saw of a config dir: `{ configDir, signedIn, org, at }`. */
export const seenFile = (state, key) => join(state, 'seen', `${key}.json`)

// ---------- state I/O ----------

/** A parsed JSON object, or null when the file is missing, unreadable or not an object. */
export function readJson(file) {
  try {
    const value = JSON.parse(readFileSync(file, 'utf8'))
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null
  } catch {
    return null
  }
}

/** Write through a temp file and a rename, so a reader never sees half a file. False when it failed. */
export function writeText(file, text) {
  const tmp = `${file}.${process.pid}.tmp`
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    writeFileSync(tmp, text, { mode: 0o600 })
    renameSync(tmp, file)
    return true
  } catch {
    try {
      unlinkSync(tmp)
    } catch {
      // nothing was written
    }
    return false
  }
}

export const writeJson = (file, value) => writeText(file, JSON.stringify(value) + '\n')

// ---------- config ----------

/** A label for a config dir nobody named: `~/.claude-work` → `work`, `~/.claude` → none. */
export function labelFromDir(dir) {
  const name = basename(dir)
  if (name === '.claude') return ''
  return name.replace(/^\.?claude[-_.]?/, '') || name
}

function adhocAccount(configDir, home) {
  const dir = normalizeDir(configDir, home)
  return { id: basename(dir), label: labelFromDir(dir), configDir: dir, key: accountKey(dir, home), adhoc: true }
}

/** accounts.json as the scripts use it: dirs absolute, keys filled in, bad entries dropped. */
export function normalizeConfig(raw, home = homedir()) {
  const accounts = []
  for (const a of Array.isArray(raw?.accounts) ? raw.accounts : []) {
    if (!a || typeof a.configDir !== 'string' || !a.configDir) continue
    const configDir = normalizeDir(a.configDir, home)
    const key = accountKey(configDir, home)
    if (accounts.some((x) => x.key === key)) continue
    const str = (v) => (typeof v === 'string' && v ? v : undefined)
    accounts.push({
      id: str(a.id) ?? basename(configDir),
      label: typeof a.label === 'string' ? a.label : labelFromDir(configDir),
      configDir,
      key,
      group: str(a.group),
      type: str(a.type),
      org: str(a.org),
    })
  }
  const configured = accounts.length > 0
  // no file yet: one unlabelled account, the default config dir
  if (!configured) accounts.push({ ...adhocAccount(join(home, '.claude'), home), id: 'default', adhoc: false })
  const fallback = accounts.find((a) => a.id === raw?.default) ?? accounts[0]
  const rules = (Array.isArray(raw?.rules) ? raw.rules : []).filter(
    (r) => r && typeof r.match === 'string' && r.match && accounts.some((a) => a.id === r.account),
  )
  const stale = Number(raw?.footer?.staleAfterMinutes)
  return {
    configured,
    accounts,
    default: fallback.id,
    rules: rules.map((r) => ({ match: r.match, account: r.account })),
    footer: {
      show: raw?.footer?.show === 'all' ? 'all' : DEFAULT_FOOTER.show,
      staleAfterMinutes: Number.isFinite(stale) && stale > 0 ? stale : DEFAULT_FOOTER.staleAfterMinutes,
    },
    // the Claude Code status line: `loadout: false` leaves the session's loadout off its first line
    // `wrap: false`: print fleet's own status line instead of the one setup found and wrapped
    statusLine: { loadout: raw?.statusLine?.loadout !== false, version: raw?.statusLine?.version !== false, wrap: raw?.statusLine?.wrap !== false },
    // the usage API (the Fable cap) is read only for accounts opted in: true, or a list of account ids (usage/api.mjs)
    usageApi: raw?.usageApi === true ? true : Array.isArray(raw?.usageApi) ? raw.usageApi.filter((x) => typeof x === 'string') : false,
  }
}

export function loadConfig(env = process.env) {
  const p = paths(env)
  return normalizeConfig(readJson(p.config), p.home)
}

// ---------- limits: one rule for every writer ----------

/** A reset time as epoch ms, or null. Accepts unix seconds, epoch ms and ISO strings. */
export function resetMsOf(v) {
  if (v === null || v === undefined || v === '') return null
  const t = typeof v === 'number' ? (v > 1e12 ? v : v * 1000) : Date.parse(v)
  return Number.isFinite(t) ? t : null
}

/**
 * Choose the reading that describes the CURRENT window.
 *
 * Several panes on one login each hold their own last numbers, and an idle pane's are hours old. No fixed
 * order between readings is right, so none is used:
 *
 *   1. A window whose reset time has passed is over. It is dropped, so a finished window is never shown
 *      as the current one.
 *   2. Of what is left, the window with the LATEST reset is the current one.
 *   3. Within one window the HIGHEST percentage wins: usage only goes up inside a window. (The one
 *      exception is an admin raising the limit; that reads high until the reset.)
 *
 * A reading with no reset time cannot expire, so it counts only while fresh, loses to any reading that has
 * one, and between two of them the newer one wins. Ties keep the earlier candidate.
 *
 * Candidates: { pct, reset: ms | null, at: ms seen }.
 */
export function pickWindow(cands, now) {
  let best = null
  for (const c of cands) {
    if (!c || !Number.isFinite(c.pct)) continue
    if (c.reset !== null) {
      if (c.reset <= now) continue
    } else if (now - (c.at || 0) > NO_RESET_MAX_AGE_MS) {
      continue
    }
    if (!best) best = c
    else if (c.reset === null && best.reset === null) {
      if ((c.at || 0) > (best.at || 0)) best = c
    } else if (best.reset === null) best = c
    else if (c.reset === null) {
      // a known window beats an unknown one
    } else if (Math.abs(c.reset - best.reset) <= SAME_WINDOW_MS) {
      if (c.pct > best.pct) best = c
    } else if (c.reset > best.reset) best = c
  }
  return best
}

export function isWindow(node) {
  if (!node || typeof node !== 'object') return false
  const pct = node.used_percentage
  return pct !== null && pct !== '' && typeof pct !== 'boolean' && Number.isFinite(Number(pct))
}

/** A `{ used_percentage, resets_at }` node as a pickWindow candidate, or null. */
export function candOf(node, at) {
  if (!isWindow(node)) return null
  return { pct: Number(node.used_percentage), reset: resetMsOf(node.resets_at), at: Number(at) || 0 }
}

function sameReading(a, b) {
  if (a.pct !== b.pct) return false
  if (a.reset === null || b.reset === null) return a.reset === b.reset
  return Math.abs(a.reset - b.reset) <= SAME_WINDOW_MS
}

/**
 * Merge one session's `rate_limits` (seen at `at`) into the account's stored windows. Never last writer
 * wins: each window goes through pickWindow against what is stored, and a window that is over is removed.
 * `changed` is false when the stored windows already say the same thing, so the file is left alone.
 */
export function mergeLimits(stored, rateLimits, at, now) {
  const old = stored && typeof stored === 'object' ? stored : {}
  const mine = rateLimits && typeof rateLimits === 'object' ? rateLimits : {}
  const limits = {}
  let changed = false
  for (const name of new Set([...Object.keys(old), ...Object.keys(mine)])) {
    const theirs = candOf(old[name], old[name]?.at)
    const ours = candOf(mine[name], at)
    const best = pickWindow([theirs, ours], now)
    if (!best) {
      if (name in old) changed = true
      continue
    }
    let seen = best.at
    if (best === theirs) {
      // the same reading seen again: keep it, and move its time forward only now and then
      if (ours && sameReading(ours, theirs) && ours.at - theirs.at >= TOUCH_MS) {
        seen = ours.at
        changed = true
      }
    } else {
      changed = true
    }
    limits[name] = { used_percentage: best.pct, resets_at: best.reset === null ? null : Math.round(best.reset / 1000), at: seen }
  }
  return { limits, changed }
}

/**
 * Merge a session's `rate_limits` into acct/<key>.json. Writes only when something changed, and writes
 * nothing at all for an account that has no reading yet. Returns true when the file was written.
 */
export function publishLimits({ state, key, configDir, rateLimits, at, now = Date.now() }) {
  const file = acctFile(state, key)
  const stored = readJson(file)
  const { limits, changed } = mergeLimits(stored?.limits, rateLimits, at ?? now, now)
  if (stored ? !changed : Object.keys(limits).length === 0) return false
  return writeJson(file, { ...stored, v: 1, configDir, limits, updatedAt: now })
}

/**
 * What the footer may show for one account, from that account's own files and nothing else: an account
 * with no state shows `--`, never another account's numbers.
 */
export function accountView(state, key, now = Date.now(), staleMs = DEFAULT_FOOTER.staleAfterMinutes * 60_000) {
  const limits = readJson(acctFile(state, key))?.limits
  const win = (name) => {
    const c = pickWindow([candOf(limits?.[name], limits?.[name]?.at)], now)
    return c ? { pct: c.pct, reset: c.reset, stale: now - c.at > staleMs } : null
  }
  return { five: win('five_hour'), week: win('seven_day'), fable: fableView(state, key, now), tokens: tokensView(readJson(tokensFile(state, key)), now) }
}

/**
 * The Fable weekly cap from the usage API reading (usage/api.mjs), or null: no reading, a window already over,
 * or a cap listed but unused (a plan lists it whether or not Fable is ever invoked).
 */
function fableView(state, key, now) {
  const rec = readJson(join(state, 'acct', `${key}.api.json`))
  const f = rec?.fable
  if (!f || !Number.isFinite(Number(f.pct))) return null
  const reset = resetMsOf(f.reset)
  if (reset !== null && reset <= now) return null
  if (f.active === false && !(Number(f.pct) > 0)) return null
  return { pct: Number(f.pct), reset, stale: false }
}

/**
 * Token counts as they stand at `now`. They come from this machine's transcripts, so they only move when
 * a session runs, and a running session refreshes them: an old file is still right, except that "today"
 * starts over at midnight and a week-old file describes a week that is gone.
 */
function tokensView(t, now) {
  if (!t || !Number.isFinite(t.day) || !Number.isFinite(t.week)) return null
  if (now - (Number(t.at) || 0) > 7 * 86_400_000) return null
  const midnight = new Date(now)
  midnight.setHours(0, 0, 0, 0)
  const today = !Number.isFinite(t.dayStart) || t.dayStart >= midnight.getTime()
  return { day: today ? t.day : 0, week: t.week }
}

// ---------- sessions ----------

export function readSession(state, id) {
  if (!isSessionId(id)) return null
  const rec = readJson(sessionFile(state, id))
  return rec && typeof rec.key === 'string' ? rec : null
}

/** Record which account a session runs under. Rewritten only when it changed or has gone unseen a while. */
export function writeSession({ state, id, key, configDir, pane = null, cwd = null, now = Date.now() }) {
  if (!isSessionId(id)) return false
  const file = sessionFile(state, id)
  const old = readJson(file)
  if (old && old.key === key && old.pane === pane && old.cwd === cwd && now - (Number(old.at) || 0) < TOUCH_MS) return false
  const ok = writeJson(file, { ...old, v: 1, key, configDir, pane, cwd, at: now })
  if (ok && !old) pruneSessions(state, now)
  return ok
}

/** Keep what Herdr was last told about a session's pane (`paneReports`) in its session record. */
export function noteTold(state, id, told) {
  const rec = readSession(state, id)
  return rec ? writeJson(sessionFile(state, id), { ...rec, told }) : false
}

/** Every session record, each with its session `id`. */
export function sessionRecords(state) {
  const dir = join(state, 'session')
  let names
  try {
    names = readdirSync(dir)
  } catch {
    return []
  }
  const out = []
  for (const name of names) {
    if (!name.endsWith('.json')) continue
    const rec = readJson(join(dir, name))
    if (rec && typeof rec.key === 'string') out.push({ ...rec, id: name.slice(0, -5) })
  }
  return out
}

/** The newest record for a pane id: for a pane whose session id Herdr doesn't know. */
export function sessionByPane(state, pane) {
  if (!pane) return null
  let best = null
  for (const rec of sessionRecords(state)) if (rec.pane === pane && (!best || (rec.at || 0) > (best.at || 0))) best = rec
  return best
}

export function pruneSessions(state, now = Date.now()) {
  const dir = join(state, 'session')
  let removed = 0
  try {
    for (const name of readdirSync(dir)) {
      const file = join(dir, name)
      try {
        if (now - statSync(file).mtimeMs > SESSION_MAX_AGE_MS) {
          unlinkSync(file)
          removed++
        }
      } catch {
        // raced with another session
      }
    }
  } catch {
    // no session dir yet
  }
  return removed
}

// ---------- focused pane → account ----------

/** Claude Code's folder name for a cwd under <config dir>/projects. */
export const slugOf = (cwd) => cwd.replace(/[^A-Za-z0-9]/g, '-')

/** `dir` and its parents, stopping below the home dir (or below the root, outside it). */
function folderLevels(cwd, home) {
  const out = []
  let dir = resolve(cwd)
  for (let i = 0; i < 40; i++) {
    out.push(dir)
    const up = dirname(dir)
    if (up === dir || up === '/' || up === home || home.startsWith(up + '/')) break
    dir = up
  }
  return out
}

/** When a folder was last used under one account: the newest transcript in its projects folder, 0 if none. */
function lastUsedAt(projectDir) {
  let newest = 0
  try {
    newest = statSync(projectDir).mtimeMs
    let seen = 0
    for (const name of readdirSync(projectDir)) {
      if (!name.endsWith('.jsonl')) continue
      if (++seen > 500) break
      try {
        newest = Math.max(newest, statSync(join(projectDir, name)).mtimeMs)
      } catch {
        // deleted meanwhile
      }
    }
  } catch {
    return 0
  }
  return newest
}

/**
 * The account last used in this folder, else in the nearest parent folder any account was used in. Two
 * accounts can share one projects folder (a symlink), which makes their transcripts look alike; the newest
 * session recorded in the folder then tells them apart.
 */
export function lastUsedAccount(accounts, cwd, home = homedir(), state = null) {
  const records = state ? sessionRecords(state) : []
  for (const dir of folderLevels(cwd, home)) {
    let best = null
    let bestAt = 0
    let bestSeen = 0
    for (const account of accounts) {
      const at = lastUsedAt(join(account.configDir, 'projects', slugOf(dir)))
      if (!at) continue
      let seen = 0
      for (const rec of records) if (rec.key === account.key && rec.cwd === dir) seen = Math.max(seen, Number(rec.at) || 0)
      if (at > bestAt || (at === bestAt && seen > bestSeen)) {
        best = account
        bestAt = at
        bestSeen = seen
      }
    }
    if (best) return best
  }
  return null
}

/** `*` and `?` stay inside one folder name, `**` crosses folders. */
function globRe(pattern) {
  const body = pattern
    .split(/(\*\*|\*|\?)/)
    .map((part) => (part === '**' ? '.*' : part === '*' ? '[^/]*' : part === '?' ? '[^/]' : part.replace(/[.+^${}()|[\]\\]/g, '\\$&')))
    .join('')
  return new RegExp(`^${body}$`)
}

/** The first rule whose glob matches the folder or one of its parents. */
export function matchRule(config, cwd, home = homedir()) {
  const levels = []
  for (let dir = resolve(cwd), i = 0; i < 40; i++) {
    levels.push(dir)
    const up = dirname(dir)
    if (up === dir) break
    dir = up
  }
  for (const rule of config.rules) {
    const re = globRe(expandHome(rule.match, home).replace(/(?<=.)\/+$/, ''))
    if (levels.some((dir) => re.test(dir))) return config.accounts.find((a) => a.id === rule.account) ?? null
  }
  return null
}

/**
 * The account behind a pane, as Herdr describes it (`herdr pane current` → result.pane), and how it was
 * found. A pane with a session uses that session's own record; only a pane without one is guessed:
 * user rule, then the account last used in the folder, then the default.
 */
export function resolveAccount({ pane, config, state, home = homedir() }) {
  const known = (rec) => config.accounts.find((a) => a.key === rec.key) ?? (typeof rec.configDir === 'string' ? adhocAccount(rec.configDir, home) : null)
  const bySession = readSession(state, pane?.agent_session?.value)
  if (bySession && known(bySession)) return { account: known(bySession), via: 'session' }
  if (pane?.agent === 'claude') {
    const byPane = sessionByPane(state, pane.pane_id)
    if (byPane && known(byPane)) return { account: known(byPane), via: 'pane' }
  }
  const cwd = pane?.foreground_cwd || pane?.cwd
  if (typeof cwd === 'string' && cwd) {
    const ruled = matchRule(config, cwd, home)
    if (ruled) return { account: ruled, via: 'rule' }
    const used = lastUsedAccount(config.accounts, cwd, home, state)
    if (used) return { account: used, via: 'folder' }
  }
  return { account: config.accounts.find((a) => a.id === config.default) ?? config.accounts[0], via: 'default' }
}

// ---------- Herdr ----------

function executable(file) {
  try {
    accessSync(file, constants.X_OK)
    return statSync(file).isFile()
  } catch {
    return false
  }
}

/** An absolute path to a program without trusting PATH to be there: the given dirs first, then usual ones. */
export function findProgram(name, env = process.env, extraDirs = []) {
  const home = homeOf(env)
  const dirs = [...extraDirs, ...(env.PATH ? env.PATH.split(delimiter) : []), '/opt/homebrew/bin', '/usr/local/bin', join(home, '.local', 'bin'), join(home, '.cargo', 'bin'), '/usr/bin', '/bin']
  for (const dir of dirs) if (dir && executable(join(dir, name))) return join(dir, name)
  return null
}

/** The herdr binary: `FLEET_HERDR_BIN` when set (and nothing else), what setup resolved, else a search. */
export function findHerdr(env = process.env, manifest = null) {
  if (env.FLEET_HERDR_BIN) return executable(env.FLEET_HERDR_BIN) ? env.FLEET_HERDR_BIN : null
  if (typeof manifest?.herdr === 'string' && executable(manifest.herdr)) return manifest.herdr
  return findProgram('herdr', env)
}

/**
 * The pane that has focus in the Herdr UI, or null when Herdr can't say in time. A command segment runs on
 * the Herdr server, with no pane of its own; from inside a pane the pane's own id is taken out of the
 * environment first, because with it `herdr pane current` answers "the calling pane".
 */
export function focusedPane(herdr, env = process.env, timeoutMs = HERDR_TIMEOUT_MS) {
  const clean = { ...env, HOME: homeOf(env) }
  for (const name of ['HERDR_PANE_ID', 'HERDR_TAB_ID', 'HERDR_WORKSPACE_ID']) delete clean[name]
  try {
    const out = execFileSync(herdr, ['pane', 'current'], { encoding: 'utf8', timeout: timeoutMs, stdio: ['ignore', 'pipe', 'ignore'], env: clean })
    const pane = JSON.parse(out)?.result?.pane
    return pane && typeof pane === 'object' ? pane : null
  } catch {
    return null
  }
}

// ---------- formatting ----------

/** `27%`, `~27%` when the reading is old, `--` when there is none. */
export const fmtPct = (win) => (win ? `${win.stale ? '~' : ''}${Math.round(win.pct)}%` : '--')

/** Compact magnitude: the scale is the question, not the digits. */
export function fmtTokens(n) {
  if (!Number.isFinite(n) || n < 0) return '0'
  if (n >= 1e9) return `${(n / 1e9).toFixed(n < 1e10 ? 2 : 1)}B`
  if (n >= 1e6) return `${Math.round(n / 1e6)}M`
  if (n >= 1e3) return `${Math.round(n / 1e3)}k`
  return String(n)
}

/** One account, spelled out: `P 5h 27% · wk 14%`, or `W day 15M · wk 293M` for a seat with no windows. */
/** Time until a reset, as the Claude Code status line writes it: `42m`, `4h8m`, `3d0h`; '' without one. */
export function fmtLeft(reset, now = Date.now()) {
  if (!Number.isFinite(reset)) return ''
  const m = Math.max(0, Math.floor((reset - now) / 60_000))
  if (m < 60) return `${m}m`
  if (m < 1440) return `${Math.floor(m / 60)}h${m % 60}m`
  return `${Math.floor(m / 1440)}d${Math.floor((m % 1440) / 60)}h`
}

/** At or above this, a window's percent gets a `!`: Herdr's tab bar drops colour, so a mark stands in for red. */
export const HIGH_PCT = 80

/** A window's percent, `!` when high, then its time to reset in brackets: `9% (4h8m)`, `89%! (3d0h)`. */
const pctLeft = (w, now) => {
  const left = w ? fmtLeft(w.reset, now) : ''
  const high = w && Math.round(w.pct) >= HIGH_PCT ? '!' : ''
  return fmtPct(w) + high + (left ? ` (${left})` : '')
}

export function formatFocused(label, view, now = Date.now()) {
  const pre = label ? `${label} ` : ''
  const fable = view.fable ? ` · fable ${pctLeft(view.fable, now)}` : ''
  if (view.five || view.week) return `${pre}5h ${pctLeft(view.five, now)} · wk ${pctLeft(view.week, now)}${fable}`
  if (view.tokens) return `${pre}day ${fmtTokens(view.tokens.day)} · wk ${fmtTokens(view.tokens.week)}`
  return `${pre}5h -- · wk --`
}

/** One account among several: `P 4%·7%`, `W day 21M`, `X --`. */
export function formatCompact(label, view) {
  const pre = label ? `${label} ` : ''
  if (view.five || view.week) return `${pre}${fmtPct(view.five)}·${fmtPct(view.week)}`
  if (view.tokens) return `${pre}day ${fmtTokens(view.tokens.day)}`
  return `${pre}--`
}

/** True when a config dir is now signed in to another organisation than its account was set up with. */
export function orgChanged(state, account) {
  if (!account.org) return false
  const now = readJson(seenFile(state, account.key))?.org
  return typeof now === 'string' && now !== account.org
}

/** An account's label; `?` after it when the numbers may belong to another organisation's login. */
const labelOf = (state, account, fallback = '') => (account.label || fallback) + (orgChanged(state, account) ? '?' : '')

/** The footer line for one account. */
export function accountLine(account, { state, now = Date.now(), staleMs, defaultId }) {
  // the default account needs no name (it is the usual case); any other is named in full, never a letter
  const label = defaultId === undefined ? labelOf(state, account) : account.id === defaultId ? (orgChanged(state, account) ? '?' : '') : labelOf(state, { ...account, label: account.id })
  return formatFocused(label, accountView(state, account.key, now, staleMs), now)
}

/** The footer line for every configured account. */
export function allAccountsLine(config, { state, now = Date.now(), staleMs }) {
  return config.accounts.map((a) => formatCompact(labelOf(state, a, a.id), accountView(state, a.key, now, staleMs))).join('  ')
}

// ---------- Herdr sidebar: what a pane's own row is told ----------

/**
 * The Herdr source each token is reported under. One per token: Herdr orders reports per source and drops
 * one that is not newer than the last, so two tokens sent at the same moment from one source lose the
 * first whenever the second lands before it.
 */
export const PANE_SOURCES = { account: 'fleet-usage-account', usage: 'fleet-usage-numbers' }
const TOLD_VERSION = 2
/** A pane keeps its account label this long without a fresh report, so an idle agent still shows it. */
export const PANE_ACCOUNT_TTL_MS = 12 * 3_600_000

/** The two tokens a sidebar row can show: `$account` (the label) and `$usage` (the numbers, compact). */
export function paneTokens(account, { state, now = Date.now(), staleMs }) {
  return { account: labelOf(state, account, account.id ?? ''), usage: formatCompact('', accountView(state, account.key, now, staleMs)) }
}

/**
 * The `herdr pane report-metadata` calls a pane needs now, given what Herdr was last told about it (`told`,
 * kept in the session record). A token is sent when it changed, when the pane did, or when a third of its
 * lifetime has passed. One call carries one lifetime, so the two tokens go separately, each under its own
 * source: the label lasts `PANE_ACCOUNT_TTL_MS`, the numbers as long as the footer trusts a reading
 * (`usageTtlMs`). Sequence numbers only go up, so a later report of a token always replaces an earlier one.
 * @returns {{ calls: string[][], told: object | null }} argument lists for herdr; `told` null: nothing to send
 */
export function paneReports(told, { pane, tokens, now = Date.now(), usageTtlMs }) {
  // v: how reports are addressed; what an older collector said it sent counts as never sent
  const same = told?.v === TOLD_VERSION && told.pane === pane
  const last = Number(told?.seq) || 0
  let seq = Math.max(now, last + 1)
  const next = { v: TOLD_VERSION, pane, account: tokens.account, accountAt: same ? Number(told.accountAt) || 0 : 0, usage: tokens.usage, usageAt: same ? Number(told.usageAt) || 0 : 0, seq: last }
  const calls = []
  const send = (name, ttlMs) => {
    const value = String(tokens[name]).replace(/[\u0000-\u001f]+/g, ' ')
    calls.push(['pane', 'report-metadata', pane, '--source', PANE_SOURCES[name], '--seq', String(seq), '--ttl-ms', String(Math.round(ttlMs)), '--token', `${name}=${value}`])
    next[`${name}At`] = now
    next.seq = seq++
  }
  if (!same || told.account !== tokens.account || now - next.accountAt > PANE_ACCOUNT_TTL_MS / 3) send('account', PANE_ACCOUNT_TTL_MS)
  if (!same || told.usage !== tokens.usage || now - next.usageAt > usageTtlMs / 3) send('usage', usageTtlMs)
  return { calls, told: calls.length ? next : null }
}
