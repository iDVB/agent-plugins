#!/usr/bin/env node
/**
 * fleet-msg: send one message to another agent without typing into its pane. Sender side only: no
 * daemon, no MCP server, no hooks, nothing for the receiver to run.
 *
 *   fleet-msg send <to> [--from <name>] [--allow-typing] <text...>   (text on stdin with `-`)
 *   fleet-msg ask --loadout <l> [--to <name>] [--wait <s>] <question...|->   ask a live agent on loadout <l>
 *   fleet-msg reply <id> <answer...|->     answer an ask (run by the asked agent)
 *   fleet-msg selftest     post a marker line to this session's own inbox socket
 *
 *   fleet-msg who [--json]  every live agent: its address, role or task, place, harness, loadout, pane, session
 *
 * <to> is an address (registry.mjs, #446): coordinator@<place>, <place> (its coordinator), <task>@<place>, a bare
 * <task>, `coordinator` (your own place's), a pane id or a session id; an old Herdr name works last. It resolves
 * live (Herdr's agent list ∩ the session registry); delivery goes by the target's session id:
 *   claude -> one JSON line on the session's inbox socket (found in <claude dir>/sessions/<pid>.json)
 *   codex  -> `codex queue --thread <id> --message <text>`
 *   other  -> exit 2; with --allow-typing, `herdr agent prompt`, only when idle or done and unfocused
 *
 * ask/reply (#243): the agent is found by its Herdr pane token `loadout=<l>`; the ask and the answer arrive
 * fenced; the asked loadout's `asks.from` (default: coordinator only) is checked by `reply`, in the asked
 * agent. Records, long answers and ask → reply times live in the asker's tree (lib/fleet-asks.mjs).
 *
 * Exit: 0 sent; 1 bad usage, name, target or text; 2 no native channel; 3 delivery failed;
 * 4 --wait ran out (the answer still comes as a message); 5 the asked loadout doesn't take asks from you.
 * The Claude socket line format and the sessions registry are undocumented (Claude Code 2.1.224+).
 * Never opens the *.key files there and never reads CLAUDE_CODE_MESSAGING_TOKEN: not needed on
 * macOS/Linux.
 */
import { execFileSync, spawn } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { createConnection } from 'node:net'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  DEFAULT_ASKS_FROM,
  MAX_WAIT,
  REPLY_CAP,
  askMessage,
  askPaths,
  asksFrom,
  hasLoadout,
  logMetric,
  mayAsk,
  newId,
  parseId,
  readRecord,
  refusalMessage,
  replyMessage,
  writeRecord,
} from './lib/fleet-asks.mjs'

import { loadLayers, resolveLoadout, treeRoot } from './loadout-resolve.mjs'
import { AddressError, accountLabel, addressOf, displayName, isCoordinatorSession, liveAgents, resolveAddress, selfAddress, whoLines } from './registry.mjs'
import { isMain } from './lib/is-main.mjs'
import { FALLBACK_MS, INBOX_SINCE, atLeast, claim, enqueue } from './lib/fleet-inbox.mjs'

export const NAME = /^[a-z][a-z0-9_-]{0,31}$/
/** An address as typed: a word, `who@place`, a pane id or a session id (registry.mjs says what each means). */
export const ADDRESS = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,96}$/
export const MAX_TEXT = 8000

class Fail extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

function checkRecipient(to, what) {
  if (!ADDRESS.test(to ?? ''))
    throw new Fail(1, `${what} must be an address (coordinator@<place>, <task>@<place>, a pane or session id), got: ${to ?? '(none)'}`)
}

const checkName = checkRecipient

export function checkText(text) {
  if (!text || !text.trim()) throw new Fail(1, 'empty message')
  if (text.length > MAX_TEXT)
    throw new Fail(
      1,
      `message is over ${MAX_TEXT} characters: write it to a file and send the path`,
    )
  return text.trim()
}

/** claude | codex | other, from Herdr's `agent` field. */
export function route(agent) {
  return agent === 'claude' || agent === 'codex' ? agent : 'other'
}

/**
 * The tag before the text (#685): `⟦fm <sender address>⟧`, nothing else. What the tag means, how to reply and how to
 * treat a peer's request load once per session (trials.mjs `msgRuleLine`), not on every message. The sender's
 * address is its reply address; a session id when it has no other.
 */
export function envelope({ from, session }) {
  const to = from ?? session
  return to ? `⟦fm ${to}⟧` : '⟦fm ? (outside Herdr, no reply address)⟧'
}

/** A message that only acknowledges (#685): every message costs the receiver its wrapper, so silence means received. */
export const ACK = /^(ok(ay)?|k|thanks?( you)?|thx|ty|got it|on it|ack(nowledged)?|noted|will do|roger|sounds good|great|perfect|cool|👍|🙏)[\s.!,]*(thanks?( you)?)?[\s.!]*$/i

/** Claude config dirs' sessions/ folders ($CLAUDE_CONFIG_DIR, then ~/.claude*). */
export function sessionDirs(env = process.env, home = homedir()) {
  const dirs = []
  if (env.CLAUDE_CONFIG_DIR) dirs.push(join(env.CLAUDE_CONFIG_DIR, 'sessions'))
  try {
    for (const n of readdirSync(home))
      if (n === '.claude' || n.startsWith('.claude-')) dirs.push(join(home, n, 'sessions'))
  } catch {
    // no home
  }
  return [...new Set(dirs)]
}

/** Session records (<digits>.json only; never the *.key files) that have an inbox socket. */
export function readRecords(dirs) {
  const recs = []
  for (const dir of dirs) {
    let names
    try {
      names = readdirSync(dir).filter((n) => /^\d+\.json$/.test(n))
    } catch {
      continue
    }
    for (const n of names) {
      try {
        const r = JSON.parse(readFileSync(join(dir, n), 'utf8'))
        if (typeof r.messagingSocketPath === 'string') recs.push(r)
      } catch {
        // partial write or unreadable
      }
    }
  }
  return recs
}

/**
 * Socket paths for a Claude session, best first: records whose sessionId matches (newest updatedAt
 * first, so the caller can fall through a dead socket). If none, a record whose name equals `name`,
 * only when exactly one matches and its cwd equals `cwd` (Herdr's), since Claude session names
 * aren't unique.
 */
export function findSockets({ id, name, cwd, dirs, claimed = null }) {
  const recs = readRecords(dirs)
  const newest = (a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0)
  const byId = id ? recs.filter((r) => r.sessionId === id) : []
  if (byId.length) return byId.sort(newest).map((r) => r.messagingSocketPath)
  const byName = name ? recs.filter((r) => r.name === name) : []
  if (byName.length === 1 && cwd && byName[0].cwd === cwd) return [byName[0].messagingSocketPath]
  // #450: a session moved to another account continues in a copy with a new id, and Herdr can keep showing the old
  // one. With the live agents' ids (`claimed`), the one record in the target's folder no live agent claims is it.
  if (!claimed || !cwd) return []
  const byCwd = recs.filter((r) => r.cwd === cwd && !claimed.has(r.sessionId))
  return byCwd.length === 1 ? [byCwd[0].messagingSocketPath] : []
}

/**
 * Write one line to a Claude inbox socket, hold 500 ms, close. Rejects if it can't connect or the
 * write doesn't finish within timeoutMs.
 */
export function postSocket({ path, from, text, holdMs = 500, timeoutMs = 5000 }) {
  const line =
    JSON.stringify({ type: 'user', message: { role: 'user', content: text }, from }) + '\n'
  return new Promise((resolve, reject) => {
    const c = createConnection({ path }, () =>
      c.write(line, () => setTimeout(() => (clearTimeout(t), c.end(), resolve()), holdMs)),
    )
    const t = setTimeout(() => {
      c.destroy()
      reject(Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }))
    }, timeoutMs)
    c.on('error', (e) => (clearTimeout(t), reject(e)))
  })
}

function runDefault(cmd, args) {
  return execFileSync(cmd, args, {
    encoding: 'utf8',
    timeout: 15000,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

function herdrAgents(run) {
  const list = JSON.parse(run('herdr', ['agent', 'list']))?.result?.agents
  return Array.isArray(list) ? list : []
}

function herdrGet(run, to) {
  let out
  try {
    out = JSON.parse(run('herdr', ['agent', 'get', to]))
  } catch (e) {
    const why = String(e.stderr || e.message).trim()
    if (/EPERM|Operation not permitted/i.test(why))
      throw new Fail(
        3,
        `can't reach Herdr (${why}). In a sandbox (Codex), re-run this command with approval to leave the sandbox.`,
      )
    return null
  }
  return out?.result?.agent ?? null
}

/**
 * The live agent an address names: the registry first (registry.mjs), then Herdr's own name lookup (an agent from
 * before 0.42.0, or one outside fleet). Returns { target (Herdr's entry), label (how to call it), all, self }.
 * Fails (code 1) on zero or several matches, naming the live places or the matches.
 */
export function findTarget({ to, run, env = process.env, home }) {
  const all = liveAgents({ run, env, ...(home ? { home } : {}) })
  const self = all?.find((a) => a.pane === env.HERDR_PANE_ID) ?? null
  if (all) {
    let hit
    try {
      hit = resolveAddress(to, { all, self, env, ...(home ? { home } : {}) })
    } catch (e) {
      if (e instanceof AddressError) throw new Fail(e.code, e.message)
      throw e
    }
    if (hit) return { target: hit.herdr, label: addressOf(hit, all, { env, ...(home ? { home } : {}) }) ?? hit.name ?? hit.pane, all, self, hit }
  }
  const t = NAME.test(to) ? herdrGet(run, to) : null
  if (t) return { target: t, label: to, all, self, hit: all?.find((a) => a.pane === t.pane_id) ?? null }
  const places = all ? [...new Set(all.flatMap((a) => [a.branch, a.label]).filter((p) => p && /^[\w.-]+$/.test(p)))].sort() : []
  throw new Fail(
    1,
    `unknown agent "${to}"${places.length ? `. Live places: ${places.join(', ')}` : ''}. \`fleet-msg who\` lists every live agent and its address`,
  )
}

/** The sender: its address (--from wins), session id, harness, and Claude session name when it is Claude. */
function whoAmI({ from, run, env, dirs, all }) {
  const list = all ?? liveAgents({ run, env }) ?? []
  const me = list.find((a) => a.pane === env.HERDR_PANE_ID)
  const sid = me?.session ?? undefined
  const claudeName =
    me?.harness === 'claude' && sid ? readRecords(dirs).find((r) => r.sessionId === sid)?.name : undefined
  // #452: the reply address is the one `who` prints; a sender Herdr doesn't list yet gets the same rule from its env
  let addr = me ? (addressOf(me, list, { env }) ?? me.name ?? me.pane) : undefined
  if (!addr && env.HERDR_PANE_ID && !from) {
    try {
      const coordinator = isCoordinatorSession(env)
      addr = selfAddress({ coordinator, task: coordinator ? null : env.FLEET_AGENT_NAME || null, cwd: process.cwd(), env, run, live: () => list }) ?? undefined
    } catch {}
  }
  return { from: from ?? addr, session: sid, harness: me?.harness, claudeName }
}

/**
 * Deliver one message. deps are injectable for tests: run(cmd, args) -> stdout, post({path, from, text}),
 * dirs (sessions folders), env.
 */
export async function send({
  to,
  from,
  text,
  allowTyping = false,
  run = runDefault,
  post = postSocket,
  dirs = sessionDirs(),
  env = process.env,
  queue = queueDefault,
}) {
  checkRecipient(to, 'recipient')
  if (from !== undefined) checkName(from, '--from')
  const body = checkText(text)
  if (ACK.test(body))
    throw new Fail(1, 'that is only an ack: silence means received. Send results, blockers or decisions (#685)')
  const found = findTarget({ to, run, env })
  const target = found.target
  const kind = route(target.agent)
  const sender = whoAmI({ from, run, env, dirs, all: found.all })
  const head = envelope({ from: sender.from, session: sender.session })
  return deliver({
    target,
    to: found.label,
    msg: `${head} ${body}`,
    from: sender.from,
    allowTyping,
    run,
    post,
    dirs,
    rec: found.hit?.rec,
    env,
    queue,
  })
}

/** Deliver a finished message (envelope included) to one Herdr agent, by its harness's own channel. */
/** #685: Herdr shows it working, and its fleet's hooks drain the inbox. */
export const takesInbox = (target, rec) => target?.agent_status === 'working' && atLeast(rec?.fleet, INBOX_SINCE)

export async function deliver({ target, to, msg, from, allowTyping, run, post, dirs, rec, env = process.env, queue }) {
  const kind = route(target.agent)
  const id = target.agent_session?.kind === 'id' ? target.agent_session.value : undefined

  if (kind === 'claude') {
    let paths = findSockets({ id, name: target.name, cwd: target.cwd, dirs })
    if (!paths.length) {
      // the session id Herdr shows may be from before a copy (#450): try the target's folder, minus every live id
      let live = []
      try {
        live = herdrAgents(run)
      } catch {}
      const claimed = new Set(live.filter((a) => a.pane_id !== target.pane_id).map((a) => a.agent_session?.value).filter(Boolean))
      paths = findSockets({ id, name: target.name, cwd: target.cwd, dirs, claimed })
    }
    if (!paths.length)
      throw new Fail(
        3,
        `no Claude session record for ${to}: the session ended, or its Claude Code is older than 2.1.224`,
      )
    // #685: a working session on a fleet that drains the inbox takes it from a hook (~15-40 tokens of wrapper, not ~110)
    if (queue && id && takesInbox(target, rec)) {
      try {
        queue({ session: id, text: msg, from: from ?? 'fleet-msg', paths, env })
        return `sent to ${to} (inbox)`
      } catch {
        // fall through to the socket
      }
    }
    let last
    for (const path of paths) {
      try {
        await post({ path, from: from ?? 'fleet-msg', text: msg })
        return `sent to ${to} (claude socket)`
      } catch (e) {
        last = e
      }
    }
    throw new Fail(
      3,
      `could not reach ${to}'s inbox socket (${last?.code ?? last?.message}): the session ended, or its Claude Code is older than 2.1.224`,
    )
  }

  if (kind === 'codex') {
    if (!id) throw new Fail(3, `${to} has no session id yet; it needs one prompt first`)
    try {
      run('codex', ['queue', '--thread', id, '--message', msg])
    } catch (e) {
      throw new Fail(3, `codex queue failed: ${String(e.stderr || e.message).trim()}`)
    }
    return `sent to ${to} (codex queue)`
  }

  if (!allowTyping)
    throw new Fail(
      2,
      `${target.agent} has no native message channel; --allow-typing types it through Herdr (only when idle or done and unfocused)`,
    )
  const ready = target.agent_status === 'idle' || target.agent_status === 'done'
  if (!ready || target.focused) {
    throw new Fail(
      2,
      `${to} is ${target.focused ? 'focused' : target.agent_status || 'in an unknown state'}; not typing into it`,
    )
  }
  try {
    run('herdr', ['agent', 'prompt', target.pane_id ?? to, msg.replace(/\s*\n\s*/g, ' ')])
  } catch (e) {
    throw new Fail(3, `herdr agent prompt failed: ${String(e.stderr || e.message).trim()}`)
  }
  return `sent to ${to} (typed)`
}

/**
 * Queue for a working Claude session: write the inbox file, then leave a detached `_fallback` that posts it to the
 * socket if no hook took it within FALLBACK_MS.
 */
function queueDefault({ session, text, from, paths, env }) {
  const path = enqueue({ session, text, env })
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '_fallback', path, from, ...paths], {
    detached: true,
    stdio: 'ignore',
    env,
  })
  child.unref()
}

/** `_fallback <inbox file> <from> <socket...>`: after the wait, take the message if it's still there and post it. */
export async function fallback({ path, from, paths, wait = FALLBACK_MS, sleep = pause, post = postSocket }) {
  await sleep(wait)
  const text = claim(path)
  if (!text) return 'taken'
  for (const p of paths) {
    try {
      await post({ path: p, from, text })
      return 'posted'
    } catch {}
  }
  return 'lost'
}

/** What wakes an idle coordinator when the person answers in the questions pane (#687); the answer itself waits. */
export const NUDGE = '⟦pane⟧ the person answered in the questions pane: run `board answers` to read it'

/**
 * Whether a Claude pane's prompt input is empty, from its visible screen with colours (`--format ansi`): the last line
 * with `❯` has nothing after it in the plain style. Dim or coloured text there is Claude Code's grey suggestion, not
 * a draft. Unsure (no such line) is not empty.
 */
export function inputEmpty(screen) {
  const lines = String(screen ?? '').split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    const at = lines[i].indexOf('❯')
    if (at < 0) continue
    let plain = ''
    let styled = false
    for (const part of lines[i].slice(at + 1).split(/(\x1b\[[0-9;]*m)/)) {
      const sgr = /^\x1b\[([0-9;]*)m$/.exec(part)
      if (sgr) {
        const codes = sgr[1] === '' ? [0] : sgr[1].split(';').map(Number)
        if (codes.includes(0) || codes.includes(39) || codes.includes(22)) styled = false
        if (codes.some((c) => c === 2 || (c >= 30 && c <= 37) || (c >= 90 && c <= 97) || c === 38)) styled = true
      } else if (!styled) plain += part.replace(/\x1b\[[^m]*?[A-Za-z]/g, '')
    }
    return plain.replace(/[│|]\s*$/, '').trim() === ''
  }
  return false
}

/**
 * `_nudge <session> <answer file>` (#687), left running by the pane. A working session's hooks take the answer within
 * FALLBACK_MS, so wait that long first. If the file is still there: when every line in it is the person's signed
 * answer, the session is Claude, its pane unfocused and its input line empty, type the answers in as a prompt (they
 * are the person's own words, ~10 tokens, no peer wrapper). Otherwise post NUDGE to the socket (~110 tokens of Claude
 * Code's peer text) and leave the answer for `board answers`.
 */
export async function nudge({ session, path, run = runDefault, dirs = sessionDirs(), post = postSocket, sleep = pause, exists = existsSync, wait = FALLBACK_MS, read = (p) => readFileSync(p, 'utf8'), check }) {
  const agentOf = () => {
    try {
      return herdrAgents(run).find((a) => a.agent_session?.value === session) ?? null
    } catch {
      return null
    }
  }
  // one line per nudge beside the inbox: why it typed or fell back to the socket
  const log = (what) => {
    try {
      appendFileSync(join(dirname(path), 'nudge.log'), `${new Date().toISOString()} ${what}\n`)
    } catch {}
  }
  let why = ''
  if (agentOf()?.agent_status === 'working') await sleep(wait)
  if (!exists(path)) return 'taken'
  const agent = agentOf()
  if (agent?.agent === 'claude' && !agent.focused && agent.agent_status !== 'blocked' && agent.pane_id) {
    try {
      const verify = check ?? (await answerChecker())
      const lines = read(path).split('\n').filter((l) => l.trim()).map(verify)
      const screen = run('herdr', ['pane', 'read', agent.pane_id, '--source', 'visible', '--format', 'ansi'])
      const signed = lines.length > 0 && lines.every((l) => l.startsWith('⟦you⟧ '))
      const empty = inputEmpty(screen)
      why = !signed ? 'unsigned answer' : !empty ? 'input not empty' : ''
      if (!why) {
        const text = claim(path)
        if (!text) return 'taken'
        run('herdr', ['agent', 'prompt', agent.pane_id, lines.map((l) => l.replace(/\n\s*/g, ' ↵ ')).join(' · ')])
        log('typed')
        return 'typed'
      }
    } catch (e) {
      why = `error: ${String(e.message).split('\n')[0]}`
    }
  } else why = !agent ? 'not in Herdr list' : agent.focused ? 'pane focused' : `${agent.agent} ${agent.agent_status}`
  log(`socket (${why})`)
  if (!exists(path)) return 'taken'
  for (const p of findSockets({ id: session, dirs })) {
    try {
      await post({ path: p, from: 'board-pane', text: NUDGE })
      return 'posted'
    } catch {}
  }
  return 'lost'
}

/** The pane answer check (board lib), with the pinned public key. */
async function answerChecker() {
  const [{ answerLine }, { readPublicKey }] = await Promise.all([
    import('../skills/board/lib/questions.mjs'),
    import('../skills/board/lib/replies.mjs'),
  ])
  const publicKey = readPublicKey()
  return (raw) => answerLine(raw, { publicKey })
}

// ---------- ask / reply ----------

const pause = (ms) => new Promise((r) => setTimeout(r, ms))
const LOADOUT = /^[a-z][a-z0-9-]*$/

/** asks.from of a loadout token (`comms`, `comms+browser`), from the loadout config seen from `cwd`. */
function policyFromConfig(loadout, cwd, home = homedir()) {
  if (!loadout) return DEFAULT_ASKS_FROM
  try {
    const loaded = loadLayers({ cwd, home })
    return asksFrom(resolveLoadout(loaded, { loadout }), loaded.defs)
  } catch {
    return DEFAULT_ASKS_FROM
  }
}

/**
 * The caller (by HERDR_PANE_ID): the name its asks carry (--from, its Herdr name, else its display name: task or
 * place, which resolve back to it), its session id, loadout token, folder and harness, and the live agents.
 */
function me({ from, run, env }) {
  let all = []
  try {
    all = liveAgents({ run, env }) ?? []
  } catch {
    // Herdr unreachable
  }
  const x = all.find((a) => a.pane === env.HERDR_PANE_ID) ?? null
  const self = x?.herdr
  const shown = x ? displayName(x, all)?.toLowerCase() : null
  return {
    name: from ?? self?.name ?? (NAME.test(shown ?? '') ? shown : undefined),
    session: x?.session ?? undefined,
    loadout: self?.tokens?.loadout ?? env.FLEET_LOADOUT,
    cwd: self?.cwd,
    harness: self?.agent,
    all,
    x,
  }
}

/** Pick the live agent on loadout `l`: --to if given, else the only one, else the one named `l`. */
export function pickByLoadout(agents, l, { to, self } = {}) {
  const live = agents.filter((a) => a.name && a.name !== self && hasLoadout(a.tokens?.loadout, l))
  if (to) {
    const hit = live.find((a) => a.name === to)
    if (hit) return hit
    throw new Fail(
      1,
      `${to} is not a live ${l} agent (live: ${live.map((a) => a.name).join(', ') || 'none'})`,
    )
  }
  if (!live.length) throw new Fail(1, `no live ${l} agent — ask your coordinator`)
  if (live.length === 1) return live[0]
  const named = live.find((a) => a.name === l)
  if (named) return named
  throw new Fail(
    1,
    `several live ${l} agents (${live.map((a) => a.name).join(', ')}): ask your coordinator which, then --to <name>`,
  )
}

/**
 * Ask a live agent on another loadout one question. Without wait the answer comes later as a message;
 * with wait (seconds, at most MAX_WAIT) it is printed, or the timeout is reported (exit 4), never retried.
 */
export async function ask({
  loadout,
  question,
  to,
  from,
  wait,
  allowTyping = false,
  run = runDefault,
  post = postSocket,
  dirs = sessionDirs(),
  env = process.env,
  now = Date.now,
  sleep = pause,
  pollMs = 500,
  cwd = process.cwd(),
}) {
  if (!LOADOUT.test(loadout ?? ''))
    throw new Fail(1, `--loadout must be a loadout name, got: ${loadout ?? '(none)'}`)
  if (to !== undefined) checkRecipient(to, '--to')
  if (from !== undefined) checkName(from, '--from')
  if (wait !== undefined && !(Number.isFinite(wait) && wait > 0 && wait <= MAX_WAIT))
    throw new Fail(1, `--wait takes seconds, 1 to ${MAX_WAIT}`)
  const body = checkText(question)
  const self = me({ from, run, env })
  if (!self.name)
    throw new Fail(
      1,
      'ask needs your Herdr name (run inside Herdr, or --from <name>) so the answer can come back',
    )
  let agents
  try {
    agents = herdrAgents(run)
  } catch (e) {
    throw new Fail(3, `can't list Herdr agents (${String(e.stderr || e.message).trim()})`)
  }
  // --to: any address (registry.mjs) of a live agent on that loadout, else a Herdr name among them
  let target = null
  if (to !== undefined) {
    try {
      const hit = resolveAddress(to, { all: self.all, self: self.x, env })
      if (hit && hasLoadout(hit.herdr.tokens?.loadout ?? hit.loadout, loadout)) target = hit.herdr
    } catch (e) {
      if (!(e instanceof AddressError)) throw e
    }
  }
  target ??= pickByLoadout(agents, loadout, { to, self: self.name })
  const root = treeRoot(self.cwd ?? cwd) ?? cwd
  const id = newId(self.name)
  const p = askPaths(root, id)
  const askedAt = now()
  const rec = {
    id,
    from: self.name,
    fromLoadout: self.loadout ?? null,
    to: target.name ?? target.pane_id,
    toSession: target.agent_session?.kind === 'id' ? target.agent_session.value : null,
    loadout,
    askedAt,
  }
  if (wait) rec.waitUntil = askedAt + wait * 1000
  writeRecord(p.record, rec)
  await deliver({
    target,
    to: target.name ?? target.pane_id,
    msg: askMessage({ id, from: self.name, fromLoadout: self.loadout, question: body }),
    from: self.name,
    allowTyping,
    run,
    post,
    dirs,
  })
  logMetric(p.metrics, {
    event: 'ask',
    id,
    from: self.name,
    to: target.name,
    loadout,
    wait: wait ?? null,
  })
  if (!wait) return `asked ${target.name} (${loadout}), id ${id}: the answer comes as a message`

  for (;;) {
    const r = readRecord(p.record)
    if (r?.status === 'answered') return r.message
    if (r?.status === 'refused') throw new Fail(5, r.message)
    if (now() >= rec.waitUntil) break
    await sleep(pollMs)
  }
  logMetric(p.metrics, { event: 'timeout', id, to: target.name, ms: now() - askedAt })
  throw new Fail(
    4,
    `no answer from ${target.name} within ${wait}s (ask ${id}); it will come as a message. Don't ask again.`,
  )
}

/**
 * Answer an ask. Runs in the asked agent: checks the ask was to it, then its own loadout's asks.from
 * against the asker's live loadout token, then sends the answer fenced as data (over REPLY_CAP: a file).
 */
export async function reply({
  id,
  text,
  run = runDefault,
  post = postSocket,
  dirs = sessionDirs(),
  env = process.env,
  now = Date.now,
  policy = policyFromConfig,
  cwd = process.cwd(),
  home = homedir(),
}) {
  const parsed = parseId(id)
  if (!parsed)
    throw new Fail(1, `not an ask id: ${id ?? '(none)'} (it looks like <asker>.<6 chars>)`)
  if (!text || !text.trim()) throw new Fail(1, 'empty answer')
  const answer = text.trim()
  const self = me({ run, env })
  if (!self.name) throw new Fail(1, 'reply needs your Herdr name: run it inside Herdr')
  const asker = findTarget({ to: parsed.asker, run, env }).target
  const root = treeRoot(asker.cwd ?? cwd) ?? asker.cwd ?? cwd
  const p = askPaths(root, parsed.id)
  const rec = readRecord(p.record)
  if (!rec) throw new Fail(1, `no ask ${parsed.id} in ${parsed.asker}'s folder`)
  if (rec.toSession && self.session ? rec.toSession !== self.session : rec.to !== self.name)
    throw new Fail(1, `ask ${parsed.id} was for ${rec.to}, not ${self.name}`)
  if (rec.status) throw new Fail(1, `ask ${parsed.id} is already ${rec.status}`)
  const waiting = rec.waitUntil && now() < rec.waitUntil - 1000
  const send = (msg) =>
    deliver({
      target: asker,
      to: parsed.asker,
      msg,
      from: self.name,
      allowTyping: false,
      run,
      post,
      dirs,
    })

  const allowed = policy(self.loadout, cwd, home)
  if (
    !mayAsk(allowed, {
      asker: parsed.asker,
      askerLoadout: asker.tokens?.loadout,
      coordinator: isCoordinator(env.FLEET_COORDINATOR, asker, run, env) ? parsed.asker : env.FLEET_COORDINATOR,
    })
  ) {
    const message = refusalMessage({
      id: parsed.id,
      from: self.name,
      loadout: self.loadout,
      allowed,
    })
    writeRecord(p.record, { ...rec, status: 'refused', message, repliedAt: now() })
    logMetric(p.metrics, {
      event: 'refused',
      id: parsed.id,
      to: self.name,
      ms: now() - rec.askedAt,
    })
    if (!waiting) await send(message).catch(() => {})
    throw new Fail(
      5,
      `not sent: your loadout's asks.from allows ${allowed.join(', ')}; ${parsed.asker} (loadout ${asker.tokens?.loadout ?? 'unknown'}) is not on it. ${parsed.asker} was told; don't answer it another way.`,
    )
  }

  let file
  if (answer.length > REPLY_CAP) {
    file = p.reply
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, `${answer}\n`)
  }
  const message = replyMessage({
    id: parsed.id,
    from: self.name,
    fromLoadout: self.loadout,
    answer,
    file,
  })
  writeRecord(p.record, { ...rec, status: 'answered', message, repliedAt: now() })
  logMetric(p.metrics, {
    event: 'reply',
    id: parsed.id,
    to: self.name,
    ms: now() - rec.askedAt,
    chars: answer.length,
    file: Boolean(file),
  })
  if (waiting) return `answered ${parsed.asker} (it is waiting and reads it from the ask record)`
  try {
    await send(message)
  } catch (e) {
    throw new Fail(3, `${e.message}; the answer is saved in ${p.record}`)
  }
  return `answered ${parsed.asker}${file ? ` (long: ${file})` : ''}`
}

/** True when FLEET_COORDINATOR (an address, or an old Herdr name) names the asker's live session. */
function isCoordinator(coordinator, asker, run, env) {
  if (!coordinator) return false
  try {
    return findTarget({ to: coordinator, run, env }).target.pane_id === asker.pane_id
  } catch {
    return false
  }
}

/** `fleet-msg who`: each live agent's address, role or task, place, harness, loadout, Claude account (#450), pane and session. */
export function who({ run = runDefault, env = process.env, json = false } = {}) {
  const all = liveAgents({ run, env })
  if (!all) throw new Fail(3, "can't list Herdr agents (is Herdr running? in a sandbox, re-run with approval)")
  const account = (d) => accountLabel(d, { env })
  if (!json) return whoLines(all, { account }).join('\n')
  return JSON.stringify(
    all.map((a) => ({ address: addressOf(a, all, { env }), session: a.session, role: a.role, task: a.task, place: { workspace: a.label, branch: a.branch, tree: a.tree }, harness: a.harness, loadout: a.loadout, account: a.harness === 'claude' ? account(a.configDir) : null, configDir: a.configDir ?? null, pane: a.pane, name: a.name })),
    null,
    2,
  )
}

/** Post a marker to this session's own inbox socket. */
export async function selftest({ env = process.env, post = postSocket } = {}) {
  const path = env.CLAUDE_CODE_MESSAGING_SOCKET
  if (!path)
    throw new Fail(
      3,
      'CLAUDE_CODE_MESSAGING_SOCKET is not set: not inside a Claude Code 2.1.224+ session',
    )
  try {
    await post({
      path,
      from: 'fleet-msg-selftest',
      text: 'fleet-msg selftest: if you can read this, the inbox socket works. No action needed.',
    })
  } catch (e) {
    throw new Fail(
      3,
      `self post failed (${e.code ?? e.message}): the socket line format may have changed`,
    )
  }
  return 'selftest line posted to own socket'
}

async function stdinText() {
  let raw = ''
  for await (const chunk of process.stdin) raw += chunk
  return raw
}

const USAGE = [
  'usage: fleet-msg send <to> [--from <name>] [--allow-typing] <text...|->   <to>: coordinator@<place>, <place>, <task>@<place>, <task>, a pane or session id',
  '       fleet-msg ask --loadout <l> [--to <name>] [--wait <s>] [--from <name>] [--allow-typing] <question...|->',
  '       fleet-msg reply <id> <answer...|->',
  '       fleet-msg who [--json]',
  '       fleet-msg selftest',
].join('\n')

/** Flags before the text; everything after the first text word is text ("--from" in a message is a word). */
function parseArgs(rest, flags, positional) {
  const opts = {}
  const pos = []
  let i = 0
  for (; i < rest.length; i++) {
    const f = flags[rest[i]]
    if (f === 'bool') opts[rest[i].slice(2)] = true
    else if (f === 'value') opts[rest[i].slice(2)] = rest[++i]
    else if (pos.length < positional) pos.push(rest[i])
    else break
  }
  return { opts, pos, text: rest.slice(i) }
}

/** CLI. stdin and deps (send's run/post/dirs) are injectable for tests. */
export async function main(
  argv = process.argv.slice(2),
  env = process.env,
  { stdin = stdinText, ...deps } = {},
) {
  const [cmd, ...rest] = argv
  const textOf = async (t) => (t.length === 1 && t[0] === '-' ? await stdin() : t.join(' '))
  try {
    if (cmd === '_nudge') {
      await nudge({ session: rest[0], path: rest[1] })
      return 0
    }
    if (cmd === '_fallback') {
      const [path, from, ...paths] = rest
      await fallback({ path, from, paths })
      return 0
    }
    if (cmd === 'selftest') {
      process.stdout.write(`${await selftest({ env })}\n`)
      return 0
    }
    let out
    if (cmd === 'who') {
      process.stdout.write(`${who({ env, json: rest.includes('--json'), ...deps })}\n`)
      return 0
    }
    if (cmd === 'send') {
      const { opts, pos, text } = parseArgs(
        rest,
        { '--from': 'value', '--allow-typing': 'bool' },
        1,
      )
      out = await send({
        to: pos[0],
        from: opts.from,
        text: await textOf(text),
        allowTyping: Boolean(opts['allow-typing']),
        env,
        ...deps,
      })
    } else if (cmd === 'ask') {
      const { opts, text } = parseArgs(
        rest,
        {
          '--loadout': 'value',
          '--to': 'value',
          '--wait': 'value',
          '--from': 'value',
          '--allow-typing': 'bool',
        },
        0,
      )
      out = await ask({
        loadout: opts.loadout,
        to: opts.to,
        from: opts.from,
        wait: opts.wait === undefined ? undefined : Number(opts.wait),
        allowTyping: Boolean(opts['allow-typing']),
        question: await textOf(text),
        env,
        ...deps,
      })
    } else if (cmd === 'reply') {
      const { pos, text } = parseArgs(rest, {}, 1)
      out = await reply({ id: pos[0], text: await textOf(text), env, ...deps })
    } else throw new Fail(1, USAGE)
    process.stdout.write(`${out}\n`)
    return 0
  } catch (e) {
    process.stderr.write(`fleet-msg: ${e.message}\n`)
    return Number.isInteger(e.code) ? e.code : 3
  }
}

if (isMain(import.meta.url)) {
  process.exit(await main())
}
