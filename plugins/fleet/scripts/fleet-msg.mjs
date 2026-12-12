#!/usr/bin/env node
/**
 * fleet-msg: send one message to another agent without typing into its pane. Sender side only: no
 * daemon, no MCP server, no hooks, nothing for the receiver to run.
 *
 *   fleet-msg send <to> [--from <name>] [--allow-typing] <text...>   (text on stdin with `-`)
 *   fleet-msg selftest     post a marker line to this session's own inbox socket
 *
 * <to> is a Herdr agent name. `herdr agent get` says which harness it runs and its native session id:
 *   claude -> one JSON line on the session's inbox socket (found in <claude dir>/sessions/<pid>.json)
 *   codex  -> `codex queue --thread <id> --message <text>`
 *   other  -> exit 2; with --allow-typing, `herdr agent prompt`, only when idle or done and unfocused
 *
 * Exit: 0 sent; 1 bad usage, name, target or text; 2 no native channel; 3 delivery failed.
 * The Claude socket line format and the sessions registry are undocumented (Claude Code 2.1.224+).
 * Never opens the *.key files there and never reads CLAUDE_CODE_MESSAGING_TOKEN: not needed on
 * macOS/Linux.
 */
import { execFileSync } from 'node:child_process'
import { readFileSync, readdirSync } from 'node:fs'
import { createConnection } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

export const NAME = /^[a-z][a-z0-9_-]{0,31}$/
export const MAX_TEXT = 8000

class Fail extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

function checkName(name, what) {
  if (!NAME.test(name ?? ''))
    throw new Fail(
      1,
      `${what} must be a Herdr agent name ([a-z][a-z0-9_-]{0,31}), got: ${name ?? '(none)'}`,
    )
}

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
 * One line before the text: who sent it, from what, how to reply. `from` is the sender's Herdr name
 * (none: no reply command); `claudeName` is its Claude session name, for the SendMessage hint.
 */
export function envelope({ from, fromHarness, toHarness, claudeName }) {
  const who = `${from ?? 'an unnamed agent'}${fromHarness ? ` (${fromHarness})` : ''}`
  const hint =
    claudeName && fromHarness === 'claude' && toHarness === 'claude'
      ? ` or SendMessage to "${claudeName}"`
      : ''
  return from
    ? `[fleet-msg from ${who}; reply: fleet-msg send ${from} "<text>"${hint}]`
    : `[fleet-msg from ${who}; it has no Herdr name, so no reply address]`
}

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
export function findSockets({ id, name, cwd, dirs }) {
  const recs = readRecords(dirs)
  const newest = (a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0)
  const byId = id ? recs.filter((r) => r.sessionId === id) : []
  if (byId.length) return byId.sort(newest).map((r) => r.messagingSocketPath)
  const byName = name ? recs.filter((r) => r.name === name) : []
  return byName.length === 1 && cwd && byName[0].cwd === cwd ? [byName[0].messagingSocketPath] : []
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

function getTarget(run, to) {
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
    throw new Fail(1, `unknown agent "${to}" (herdr agent get failed: ${why})`)
  }
  const a = out?.result?.agent
  if (!a) throw new Fail(1, `unknown agent "${to}"`)
  return a
}

/** The sender: Herdr name (--from wins), harness, and Claude session name when it is Claude. */
function whoAmI({ from, run, env, dirs }) {
  let me
  try {
    me = herdrAgents(run).find((a) => a.pane_id && a.pane_id === env.HERDR_PANE_ID)
  } catch {
    // Herdr unreachable: the target lookup already worked, so this is rare
  }
  const sid = me?.agent_session?.kind === 'id' ? me.agent_session.value : undefined
  const claudeName =
    me?.agent === 'claude' && sid
      ? readRecords(dirs).find((r) => r.sessionId === sid)?.name
      : undefined
  return { from: from ?? me?.name ?? undefined, harness: me?.agent, claudeName }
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
}) {
  checkName(to, 'recipient')
  if (from !== undefined) checkName(from, '--from')
  const body = checkText(text)
  const target = getTarget(run, to)
  const kind = route(target.agent)
  const sender = whoAmI({ from, run, env, dirs })
  const head = envelope({
    from: sender.from,
    fromHarness: sender.harness,
    toHarness: kind,
    claudeName: sender.claudeName,
  })
  const msg = `${head}\n${body}`
  const id = target.agent_session?.kind === 'id' ? target.agent_session.value : undefined

  if (kind === 'claude') {
    const paths = findSockets({ id, name: to, cwd: target.cwd, dirs })
    if (!paths.length)
      throw new Fail(
        3,
        `no Claude session record for ${to}: the session ended, or its Claude Code is older than 2.1.224`,
      )
    let last
    for (const path of paths) {
      try {
        await post({ path, from: sender.from ?? 'fleet-msg', text: msg })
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
    run('herdr', ['agent', 'prompt', to, `${head} ${body.replace(/\s*\n\s*/g, ' ')}`])
  } catch (e) {
    throw new Fail(3, `herdr agent prompt failed: ${String(e.stderr || e.message).trim()}`)
  }
  return `sent to ${to} (typed)`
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

const USAGE =
  'usage: fleet-msg send <to> [--from <name>] [--allow-typing] <text...|->\n       fleet-msg selftest\n'

/** CLI. stdin and deps (send's run/post/dirs) are injectable for tests. */
export async function main(
  argv = process.argv.slice(2),
  env = process.env,
  { stdin = stdinText, ...deps } = {},
) {
  const [cmd, ...rest] = argv
  try {
    if (cmd === 'selftest') {
      process.stdout.write(`${await selftest({ env })}\n`)
      return 0
    }
    if (cmd !== 'send') throw new Fail(1, USAGE.trimEnd())
    // Flags go before the text: send [flags] <to> [flags] <text...>. Everything after the first
    // text word is text, so "--from" or "--allow-typing" inside a message are just words.
    let from
    let allowTyping = false
    let to
    let i = 0
    for (; i < rest.length; i++) {
      if (rest[i] === '--from') from = rest[++i]
      else if (rest[i] === '--allow-typing') allowTyping = true
      else if (to === undefined) to = rest[i]
      else break
    }
    const t = rest.slice(i)
    const text = t.length === 1 && t[0] === '-' ? await stdin() : t.join(' ')
    process.stdout.write(`${await send({ to, from, text, allowTyping, env, ...deps })}\n`)
    return 0
  } catch (e) {
    process.stderr.write(`fleet-msg: ${e.message}\n`)
    return e instanceof Fail ? e.code : 3
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  process.exit(await main())
}
