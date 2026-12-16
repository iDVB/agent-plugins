#!/usr/bin/env node
/**
 * registry (#446): who each agent is, by session id, so nothing depends on a name that drifts.
 *
 * Every Claude Code and Codex session writes `<state>/fleet/agents/<session id>.json` at SessionStart (start, resume,
 * compact): `{ session, harness, pane, workspace, cwd, tree, branch, repo, role, task, loadout, coordinator, configDir, fleet, at }`
 * (`configDir`: the Claude account's config dir, #450; null for Codex).
 * `<state>` is `$XDG_STATE_HOME`, else `~/.local/state`: machine-wide, shared by every account. `role` is
 * `coordinator` (FLEET_ROLE, or a loadout whose first part is coordinator; the workspace's seat holder starts so),
 * `worker`, or `agent`; `task` is FLEET_AGENT_NAME (the `--name` it was spawned with).
 *
 * Live agents = Herdr's agent list ∩ these records, joined on the session id. A record Herdr no longer shows is
 * ignored, and pruned after PRUNE_MS. Addresses (fleet-msg send/ask, replies; see `resolve`):
 *   coordinator@<place>   the live coordinator there     <place>          the same
 *   <task>@<place>        a spawned agent there          <task>           when only one live agent has it
 *   coordinator           your own place's coordinator   <pane id> | <session id>
 *   <Herdr name>          last, the old way
 * `<place>` is a Herdr workspace label, a branch, or a tree folder with or without the repo prefix
 * (`cms` → `acme-mono-cms`), as they are now, case-insensitive.
 *
 * Display: the session hook names the Herdr agent and its tab once (its task, or its place for a coordinator) when
 * Herdr shows it unnamed. Display only: nothing reads a name back, nothing repairs one a person changed.
 *
 *   node registry.mjs session   SessionStart hook (stdin: the harness's hook JSON); silent, never fails
 *   node registry.mjs wait      the detached half: wait for Herdr to see this pane's agent, then name it once
 */
import { execFileSync, spawn } from 'node:child_process'
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve, sep } from 'node:path'

import { configDirOf, loadConfig, normalizeDir } from '../usage/lib.mjs'
import { sessionConfigDir } from './account.mjs'
import { isMain } from './lib/is-main.mjs'
import { readSeats, seatFile } from './seat.mjs'

export const PRUNE_MS = 7 * 24 * 3600 * 1000
export const WAIT_MS = 60000
const STEP_MS = 2000
export const PANE = /^w[A-Za-z0-9]+:p[A-Za-z0-9]+$/
export const SESSION = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
/** One address word: a place, task or role (`feat-cms`, `Smith_2`, `a.b`). */
const WORD = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

const runDefault = (cmd, args) =>
  execFileSync(cmd, args, { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] })

export function agentsDir(env = process.env, home = homedir()) {
  return join(env.XDG_STATE_HOME || join(home, '.local', 'state'), 'fleet', 'agents')
}

const herdrJson = (run, args) => {
  try {
    return JSON.parse(run('herdr', args))
  } catch {
    return null
  }
}

/** Herdr's live agents, or null when Herdr doesn't answer. */
export function herdrAgents(run = runDefault) {
  const list = herdrJson(run, ['agent', 'list'])?.result?.agents
  return Array.isArray(list) ? list : null
}

/** `{ tree, branch, repo }` for a folder, from the files under `.git` (no git process). Nulls outside a repo. */
export function gitInfo(dir) {
  let d = resolve(dir || '.')
  for (let i = 0; i < 64; i++) {
    const g = join(d, '.git')
    let st = null
    try {
      st = statSync(g)
    } catch {}
    if (st) {
      let gitdir = g
      let main = d
      if (st.isFile()) {
        try {
          const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(g, 'utf8'))
          if (m) gitdir = resolve(d, m[1].trim())
        } catch {}
        const at = gitdir.lastIndexOf(`${sep}.git${sep}worktrees${sep}`)
        if (at >= 0) main = gitdir.slice(0, at)
      }
      let branch = null
      try {
        branch = /^ref: refs\/heads\/(.+)$/m.exec(readFileSync(join(gitdir, 'HEAD'), 'utf8'))?.[1]?.trim() ?? null
      } catch {}
      return { tree: d, branch, repo: basename(main) }
    }
    const up = dirname(d)
    if (up === d) break
    d = up
  }
  return { tree: null, branch: null, repo: null }
}

/** coordinator | worker | agent, from the launch env. */
export function roleOf(env = process.env) {
  const first = String(env.FLEET_LOADOUT ?? '').split('+')[0]
  if (env.FLEET_ROLE === 'coordinator' || first === 'coordinator') return 'coordinator'
  return env.FLEET_ROLE === 'worker' ? 'worker' : 'agent'
}

/**
 * Is this session a coordinator (#449)? Its role says so (FLEET_ROLE, or a coordinator loadout), or it holds its Herdr
 * workspace's coordinator seat (a plain start that took the seat may run on the tree's loadout).
 */
export function isCoordinatorSession(env, { home, seats } = {}) {
  if (roleOf(env) === 'coordinator') return true
  if (env.FLEET_ROLE === 'worker' || !env.HERDR_PANE_ID) return false
  const all = seats ?? readSeats(seatFile(env, home))
  return Object.values(all).some((x) => x?.pane === env.HERDR_PANE_ID)
}

/**
 * This session's own address (#449, #452): the one `fleet-msg who` prints for it, so an agent never introduces itself
 * by an address that does not resolve. Inside Herdr it is `addressOf` over the live agents, this session put in as
 * `coordinator`/`task` say (added from `cwd` and its Herdr pane when Herdr doesn't list it yet). Outside Herdr, or
 * when no place is unique, `<who>@<place>` from the checkout: the branch, else the tree folder. Null without a task
 * for a non-coordinator. Used by the role line, `loadout restart`, the fleet-msg reply envelope and `who`.
 */
export function selfAddress({ coordinator, task, cwd, env = process.env, home = homedir(), run = runDefault, live }) {
  const who = coordinator ? 'coordinator' : task
  if (!who) return null
  const g = gitInfo(cwd)
  const pane = env.HERDR_PANE_ID || null
  let all = null
  if (pane) {
    try {
      all = live ? live() : liveAgents({ run, env, home })
    } catch {}
  }
  if (all) {
    const seen = all.find((a) => a.pane === pane)
    let base = seen
    if (!base) {
      const workspace = herdrJson(run, ['pane', 'get', pane])?.result?.pane?.workspace_id ?? null
      base = { session: null, pane, workspace, label: workspace ? (labels(run).get(workspace) ?? null) : null, cwd, ...g }
    }
    const me = { ...base, role: coordinator ? 'coordinator' : base.role === 'coordinator' ? 'agent' : (base.role ?? 'agent'), task: coordinator ? null : task }
    me.places = placesOf(me)
    const addr = addressOf(me, [...all.filter((a) => a.pane !== pane), me], { env, home })
    if (addr) return addr
    const folder = me.tree ? basename(me.tree) : null
    const place = [folder, me.branch].find((p) => p && WORD.test(p))
    return place ? `${who}@${place}` : who
  }
  const place = g.branch ?? (g.tree ? basename(g.tree) : null)
  return place ? `${who}@${place}` : who
}

/** Which harness runs this hook, and its session id: the hook input's session_id first, then the env. */
export function sessionFrom(input = {}, env = process.env) {
  const codex =
    env.FLEET_HARNESS === 'codex' || (!env.CLAUDECODE && Boolean(env.CODEX_THREAD_ID || env.CODEX_SESSION_ID))
  const id = input.session_id || (codex ? env.CODEX_THREAD_ID || env.CODEX_SESSION_ID : env.CLAUDE_CODE_SESSION_ID)
  return { harness: codex ? 'codex' : 'claude', id: id && /^[\w.-]{1,128}$/.test(id) ? id : null }
}

/** The fleet version this session loaded (the plugin these scripts run from); the status line shows it. */
export const FLEET_VERSION = (() => {
  try {
    return JSON.parse(readFileSync(join(dirname(new URL(import.meta.url).pathname), '..', '.claude-plugin', 'plugin.json'), 'utf8')).version ?? null
  } catch {
    return null
  }
})()

const fileOf = (dir, session) => join(dir, `${session.replace(/[^\w.-]/g, '_')}.json`)

export function readRegistry(dir) {
  let names
  try {
    names = readdirSync(dir).filter((n) => n.endsWith('.json'))
  } catch {
    return []
  }
  const out = []
  for (const n of names) {
    try {
      const r = JSON.parse(readFileSync(join(dir, n), 'utf8'))
      if (r && typeof r.session === 'string') out.push(r)
    } catch {}
  }
  return out
}

/**
 * The session running in `pane` now (#476): the newest record for that pane, written by the SessionStart hook from the
 * hook input's session id (Claude Code's own). Herdr's guess for a pane can name another session in the same folder,
 * and an inherited CLAUDE_CODE_SESSION_ID can be stale, so a restart resumes this id. Null when there is none.
 */
export function sessionForPane(pane, { harness = null, env = process.env, home = homedir() } = {}) {
  if (!pane) return null
  const mine = readRegistry(agentsDir(env, home))
    .filter((r) => r.pane === pane && (!harness || (r.harness ?? 'claude') === harness) && typeof r.at === 'string')
    .sort((a, b) => b.at.localeCompare(a.at))
  return mine[0]?.session ?? null
}

function writeJson(file, value) {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, `${JSON.stringify(value)}\n`)
  renameSync(tmp, file)
}

/** Drop records older than PRUNE_MS whose session Herdr no longer shows (only when Herdr answered). */
export function prune(dir, list, now = Date.now) {
  if (!list) return 0
  const live = new Set(list.map(sessionOfAgent).filter(Boolean))
  let n = 0
  for (const r of readRegistry(dir)) {
    if (live.has(r.session) || now() - Date.parse(r.at ?? 0) < PRUNE_MS) continue
    rmSync(fileOf(dir, r.session), { force: true })
    n++
  }
  return n
}

/**
 * Write this session's record. Returns it, or null when the session id can't be told.
 * @param {{ env?: object, input?: object, run?: Function, home?: string, now?: () => number, cwd?: string }} o
 */
export function recordSelf({ env = process.env, input = {}, run = runDefault, home = homedir(), now = Date.now, cwd = process.cwd() } = {}) {
  const { harness, id } = sessionFrom(input, env)
  if (!id) return null
  const pane = env.HERDR_PANE_ID || null
  const workspace = pane ? (herdrJson(run, ['pane', 'get', pane])?.result?.pane?.workspace_id ?? null) : null
  const where = input.cwd || cwd
  const g = gitInfo(where)
  const rec = {
    session: id,
    harness,
    pane,
    workspace,
    cwd: where,
    tree: g.tree,
    branch: g.branch,
    repo: g.repo,
    role: roleOf(env),
    task: env.FLEET_AGENT_NAME || null,
    loadout: env.FLEET_LOADOUT || null,
    coordinator: env.FLEET_COORDINATOR || null,
    configDir: harness === 'claude' ? configDirOf({ ...env, HOME: env.HOME || home }) : null,
    fleet: FLEET_VERSION,
    at: new Date(now()).toISOString(),
  }
  const dir = agentsDir(env, home)
  writeJson(fileOf(dir, id), rec)
  try {
    prune(dir, pane ? herdrAgents(run) : null, now)
  } catch {}
  return rec
}

const sessionOfAgent = (a) => (a?.agent_session?.kind === 'id' ? a.agent_session.value : null)

/** Herdr workspace id → label. */
function labels(run) {
  const list = herdrJson(run, ['workspace', 'list'])?.result?.workspaces
  return new Map((Array.isArray(list) ? list : []).map((w) => [w.workspace_id, w.label ?? w.name ?? null]))
}

/**
 * Live agents: every agent Herdr shows, joined to its record by session id (a record found only by pane when Herdr
 * has no session id for the agent yet). Role coordinator: the record says so, or the agent holds its workspace's seat. Each: { session, harness, pane, workspace, label, cwd, tree, branch, repo,
 * role, task, loadout, name (Herdr's, display only), status, focused, herdr (the raw entry), places, rec }.
 */
export function liveAgents({ run = runDefault, env = process.env, home = homedir(), list } = {}) {
  const agents = list ?? herdrAgents(run)
  if (!agents) return null
  const recs = readRegistry(agentsDir(env, home))
  const bySession = new Map(recs.map((r) => [r.session, r]))
  const byPane = (pane) => recs.filter((r) => r.pane === pane).sort((a, b) => String(b.at).localeCompare(String(a.at)))[0]
  const wsLabel = labels(run)
  const seats = readSeats(seatFile(env, home))
  return agents
    .filter((a) => a.pane_id)
    .map((a) => {
      const sid = sessionOfAgent(a)
      const rec = (sid ? bySession.get(sid) : byPane(a.pane_id)) ?? null
      const g = a.cwd ? gitInfo(a.cwd) : { tree: rec?.tree ?? null, branch: rec?.branch ?? null, repo: rec?.repo ?? null }
      const x = {
        session: sid ?? rec?.session ?? null,
        harness: a.agent ?? rec?.harness ?? null,
        pane: a.pane_id,
        workspace: a.workspace_id ?? rec?.workspace ?? null,
        label: wsLabel.get(a.workspace_id) ?? null,
        cwd: a.cwd ?? rec?.cwd ?? null,
        tree: g.tree,
        branch: g.branch,
        repo: g.repo,
        // the workspace's seat holder is its coordinator too (herdr-wt's first agent in a bound tree starts on the
        // tree's loadout, not the coordinator role); an explicit worker never is
        role: rec?.role !== 'worker' && isSeat(seats[a.workspace_id], a.pane_id, g.tree) ? 'coordinator' : (rec?.role ?? null),
        task: rec?.task ?? null,
        loadout: rec?.loadout ?? a.tokens?.loadout ?? null,
        name: a.name ?? null,
        status: a.agent_status ?? null,
        focused: Boolean(a.focused),
        herdr: a,
        rec,
      }
      x.places = placesOf(x)
      // the Claude account it runs on (#450): its record, else the usage collector's session record
      x.configDir = x.harness === 'claude' ? sessionConfigDir(x.session, { rec, env }) : null
      return x
    })
}

const isSeat = (seat, pane, tree) => Boolean(seat?.pane && seat.pane === pane && (!seat.tree || !tree || seat.tree === tree))

/** The names a live agent's place answers to, lower case: label, branch, tree folder, tree folder minus `<repo>-`. */
export function placesOf({ label, branch, tree, repo }) {
  const out = new Set()
  const add = (s) => s && out.add(String(s).toLowerCase())
  add(label)
  add(branch)
  if (tree) {
    const folder = basename(tree)
    add(folder)
    if (repo && folder.toLowerCase().startsWith(`${repo.toLowerCase()}-`)) add(folder.slice(repo.length + 1))
  }
  return out
}

class Fail extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}
export { Fail as AddressError }

const short = (s) => (s ? String(s).slice(0, 8) : '?')
/** How an agent is shown in a list: its address, harness, pane and session. */
export const describeAgent = (a) => `${a.role === 'coordinator' ? 'coordinator' : (a.task ?? a.name ?? 'agent')} in ${a.branch ?? a.label ?? a.cwd ?? '?'} (${a.harness ?? 'agent'}, pane ${a.pane}, session ${short(a.session)})`

/** Every place name of the live agents, for an error message (workspace labels with spaces left out). */
const livePlaces = (all) => [...new Set(all.flatMap((a) => [a.label, a.branch, a.tree && basename(a.tree)]).filter((p) => p && WORD.test(p)))].sort()

/** The coordinators among `cands`; several → the workspace seat holder when exactly one of them holds a seat. */
function coordinators(cands, { env, home }) {
  const coords = cands.filter((a) => a.role === 'coordinator')
  if (coords.length < 2) return coords
  const seats = readSeats(seatFile(env, home))
  const held = coords.filter((a) => seats[a.workspace]?.pane === a.pane)
  return held.length === 1 ? held : coords
}

/** Exactly one, or a Fail listing the matches. */
function one(hits, what, all) {
  if (hits.length === 1) return hits[0]
  if (hits.length > 1)
    throw new Fail(1, `${what} matches ${hits.length} live agents: ${hits.map((a) => describeAgent(a)).join('; ')}. Use one of those addresses, a pane id or a session id`)
  return null
}

/**
 * The live agent an address names (module doc), or a Fail: zero matches (code 1, naming the live places) or several
 * (code 1, listing them). `self` (a live agent) is needed for the bare `coordinator`. Returns null for a word no
 * registry entry knows, so the caller can try Herdr's own name lookup.
 */
export function resolveAddress(to, { all, self = null, env = process.env, home = homedir() }) {
  const addr = String(to ?? '').trim()
  if (PANE.test(addr)) return one(all.filter((a) => a.pane === addr), addr, all) ?? notFound(addr, all)
  if (SESSION.test(addr) || all.some((a) => a.session === addr)) return one(all.filter((a) => a.session === addr), addr, all) ?? notFound(addr, all)
  const at = addr.indexOf('@')
  if (at >= 0) {
    const who = addr.slice(0, at)
    const place = addr.slice(at + 1).toLowerCase()
    if (!WORD.test(who) || !WORD.test(place)) throw new Fail(1, `not an address: ${addr} (coordinator@<place> or <task>@<place>)`)
    const here = all.filter((a) => a.places.has(place))
    if (!here.length) throw new Fail(1, `no live agent at "${place}". Live places: ${livePlaces(all).join(', ') || 'none'}`)
    const hits = who.toLowerCase() === 'coordinator' ? coordinators(here, { env, home }) : here.filter((a) => a.task?.toLowerCase() === who.toLowerCase())
    return one(hits, addr, all) ?? notFound(addr, all, `${place} has ${who.toLowerCase() === 'coordinator' ? 'no live coordinator' : `no live agent with task ${who}`} (there: ${here.map((a) => describeAgent(a)).join('; ')})`)
  }
  if (!WORD.test(addr)) throw new Fail(1, `not an address: ${addr || '(none)'}`)
  const word = addr.toLowerCase()
  if (word === 'coordinator') {
    if (!self) throw new Fail(1, 'a bare "coordinator" needs to know where you are: run it inside Herdr, or say coordinator@<place>')
    const mine = all.filter((a) => (self.workspace && a.workspace === self.workspace) || (self.tree && a.tree === self.tree))
    return one(coordinators(mine, { env, home }), 'coordinator', all) ?? notFound('coordinator', all, 'your place has no live coordinator')
  }
  const placed = all.filter((a) => a.places.has(word))
  const coord = one(coordinators(placed, { env, home }), addr, all)
  if (coord) return coord
  const tasked = one(all.filter((a) => a.task?.toLowerCase() === word), addr, all)
  if (tasked) return tasked
  const named = one(all.filter((a) => a.name?.toLowerCase() === word), addr, all)
  if (named) return named
  if (placed.length) throw new Fail(1, `${addr} has no live coordinator (there: ${placed.map((a) => describeAgent(a)).join('; ')}); use <task>@${addr}`)
  return null
}

function notFound(addr, all, why) {
  throw new Fail(1, `no live agent for ${addr}${why ? `: ${why}` : ''}. Live places: ${livePlaces(all).join(', ') || 'none'}`)
}

/**
 * The address that names `a` alone (#452): `coordinator@<place>` or `<task>@<place>`, the place tried as the workspace
 * label, the branch, then the tree folder (without and with the repo prefix), each only when no other live agent of
 * the same role or task answers to it (two main checkouts share the branch `main`; a seat holder does not make it
 * unique). Null when none is.
 */
export function addressOf(a, all, { env = process.env, home = homedir() } = {}) {
  const who = a.role === 'coordinator' ? 'coordinator' : a.task
  if (!who || !WORD.test(who)) return null
  const same = (x) => (who === 'coordinator' ? x.role === 'coordinator' : x.task?.toLowerCase() === who.toLowerCase())
  const folder = a.tree ? basename(a.tree) : null
  const bare = folder && a.repo && folder.toLowerCase().startsWith(`${a.repo.toLowerCase()}-`) ? folder.slice(a.repo.length + 1) : null
  for (const p of [a.label, a.branch, bare, folder]) {
    if (!p || !WORD.test(p)) continue
    const place = p.toLowerCase()
    const hits = all.filter((x) => (x.places ?? placesOf(x)).has(place) && same(x))
    if (hits.length !== 1 || hits[0].pane !== a.pane) continue
    try {
      if (resolveAddress(`${who}@${p}`, { all, env, home })?.pane === a.pane) return `${who}@${p}`
    } catch {}
  }
  return null
}

/** The display name for an agent: its task, or for a coordinator its place (`feat-cms`, `mono`). */
export function displayName(a, all) {
  if (a.role !== 'coordinator' && a.task) return a.task
  const addr = addressOf(a, all)
  return addr ? addr.slice(addr.indexOf('@') + 1).toLowerCase() : (a.task ?? null)
}

/** The account id (or config dir) for a config dir, per accounts.json; null when unknown. */
export function accountLabel(configDir, { env = process.env, home = homedir() } = {}) {
  if (!configDir) return null
  try {
    const want = normalizeDir(configDir, env.HOME || home)
    return loadConfig(env).accounts.find((a) => a.configDir === want)?.id ?? configDir
  } catch {
    return configDir
  }
}

/** `fleet-msg who` lines: one per live agent; `account(configDir)` names its Claude account (#450). */
export function whoLines(all, { account = (d) => accountLabel(d) } = {}) {
  if (!all.length) return ['no live agents in Herdr']
  return all.map((a) => {
    const addr = addressOf(a, all)
    const role = a.role === 'coordinator' ? 'coordinator' : `${a.role ?? 'agent'}${a.task ? ` · task ${a.task}` : ''}`
    const what = `${role}${a.rec ? '' : ' · no record (started before fleet 0.42.0)'}`
    const place = [...new Set([a.label, a.branch].filter(Boolean))].join(' · ')
    const acct = a.harness === 'claude' ? `  ·  account ${account(a.configDir) ?? '?'}` : ''
    return `${addr ?? a.name ?? a.pane}  ${what}  ·  ${place || a.cwd || '?'}  ·  ${a.harness ?? '?'}${a.loadout ? ` ${a.loadout}` : ''}${acct}  ·  pane ${a.pane}  ·  session ${a.session ?? '?'}`
  })
}

// ---------- display name, once ----------

/**
 * Name this pane's Herdr agent and its tab once, when Herdr shows the agent unnamed. Returns 'outside' | 'unseen' |
 * 'kept' (already named: never repaired) | 'named:<name>' | 'nothing' | 'error'.
 */
export function nameOnce({ env = process.env, run = runDefault, home = homedir() } = {}) {
  const pane = env.HERDR_PANE_ID
  if (!pane) return 'outside'
  const all = liveAgents({ run, env, home })
  if (!all) return 'error'
  const me = all.find((a) => a.pane === pane)
  if (!me) return 'unseen'
  if (me.name) return 'kept'
  const name = displayName(me, all)
  if (!name) return 'nothing'
  try {
    run('herdr', ['agent', 'rename', pane, name])
  } catch {
    return 'error'
  }
  try {
    if (me.herdr.tab_id) run('herdr', ['tab', 'rename', me.herdr.tab_id, name])
  } catch {}
  return `named:${name}`
}

const pause = (ms) => new Promise((r) => setTimeout(r, ms))

export async function waitAndName({ env = process.env, run = runDefault, home = homedir(), now = Date.now, sleep = pause, maxMs = WAIT_MS } = {}) {
  const end = now() + maxMs
  for (;;) {
    const r = nameOnce({ env, run, home })
    if (r !== 'unseen' && r !== 'error') return r
    if (now() >= end) return r
    await sleep(STEP_MS)
  }
}

function detachWait(env) {
  const child = spawn(process.execPath, [new URL(import.meta.url).pathname, 'wait'], { detached: true, stdio: 'ignore', env })
  child.unref()
}

/** SessionStart: write the record, then name the pane once (now, or detached until Herdr sees the agent). */
export function sessionHook({ env = process.env, input = {}, run = runDefault, home = homedir(), now = Date.now, detach = detachWait } = {}) {
  const rec = recordSelf({ env, input, run, home, now })
  if (!env.HERDR_PANE_ID) return rec ? 'recorded' : 'no-session'
  const r = nameOnce({ env, run, home })
  if (r === 'unseen') {
    try {
      detach(env)
    } catch {}
  }
  return r
}

async function stdinJson() {
  if (process.stdin.isTTY) return {}
  let raw = ''
  for await (const c of process.stdin) raw += c
  try {
    return JSON.parse(raw)
  } catch {
    return {}
  }
}

if (isMain(import.meta.url)) {
  try {
    const mode = process.argv[2]
    if (mode === 'session') sessionHook({ input: await stdinJson() })
    else if (mode === 'wait') await waitAndName()
  } catch {}
}
