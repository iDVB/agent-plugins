#!/usr/bin/env node
/**
 * fleet-msg: a mailbox between agents on one machine that never types into a pane.
 *
 *   fleet-msg send <to> [--from <name>] [--socket] <text...>   (or text on stdin with `-`)
 *       --socket (experimental): write straight into the recipient's Claude Code message socket, so an
 *       idle session wakes at once; falls back to the mailbox when there is no live socket.
 *   fleet-msg wait <me> [--timeout <seconds>]      block until mail arrives, print it, exit 0 (3 on timeout)
 *   fleet-msg read <me>                            print pending mail, exit 0 (1 if none)
 *
 * Why: `herdr agent prompt` types into the target pane, so it merges with whatever the human is
 * typing there. Claude Code's SendMessage avoids that, but only reaches sessions on the same Claude
 * account, and other harnesses have no SendMessage at all. A file in a shared folder reaches any of
 * them. The receiving Claude session keeps `fleet-msg wait <me>` running as a background command;
 * when mail lands the command exits and Claude Code wakes the session with its output.
 *
 * Mail lives in ${XDG_STATE_HOME:-~/.local/state}/fleet/inbox/<name>/ (one file per message, written
 * atomically); delivered mail moves to <name>/read/. Names are Herdr agent names.
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { createConnection } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

export const NAME = /^[a-z][a-z0-9_-]{0,31}$/

export function inboxRoot(env = process.env) {
  return env.FLEET_INBOX_DIR || join(env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'fleet', 'inbox')
}

function checkName(name, what) {
  if (!NAME.test(name ?? '')) throw new Error(`${what} must be a Herdr agent name ([a-z][a-z0-9_-]{0,31}), got: ${name ?? '(none)'}`)
}

/** Write one message for `to`. Returns the file path. */
export function send({ to, from, text, root = inboxRoot(), now = new Date() }) {
  checkName(to, 'recipient')
  if (from !== undefined) checkName(from, '--from')
  if (!text || !text.trim()) throw new Error('empty message')
  const dir = join(root, to)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const id = `${now.toISOString().replace(/[:.]/g, '-')}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`
  const body = `from: ${from ?? 'unknown'}\nat: ${now.toISOString()}\n\n${text.trim()}\n`
  const tmp = join(dir, `.${id}.tmp`)
  writeFileSync(tmp, body, { mode: 0o600 })
  const path = join(dir, `${id}.md`)
  renameSync(tmp, path)
  return path
}

/** Take every pending message for `me` (oldest first), moving each to read/. */
export function take({ me, root = inboxRoot() }) {
  checkName(me, 'name')
  const dir = join(root, me)
  let names
  try {
    names = readdirSync(dir).filter((n) => n.endsWith('.md')).sort()
  } catch {
    return []
  }
  const read = join(dir, 'read')
  mkdirSync(read, { recursive: true, mode: 0o700 })
  const out = []
  for (const n of names) {
    try {
      const text = readFileSync(join(dir, n), 'utf8')
      renameSync(join(dir, n), join(read, n))
      out.push(text)
    } catch {
      // taken by a concurrent reader
    }
  }
  return out
}

export function format(messages) {
  return messages.map((m) => `--- fleet-msg ---\n${m.trimEnd()}`).join('\n') + '\n'
}

export async function wait({ me, timeoutMs = 0, pollMs = 1000, root = inboxRoot() }) {
  const start = Date.now()
  for (;;) {
    const got = take({ me, root })
    if (got.length) return got
    if (timeoutMs && Date.now() - start >= timeoutMs) return []
    await new Promise((r) => setTimeout(r, pollMs))
  }
}

/**
 * Experimental (`send --socket`): the recipient's Claude Code message socket. Herdr name -> its
 * Claude session id (`herdr agent get`) -> the session record in <claude config dir>/sessions/*.json,
 * which holds `messagingSocketPath`. Undefined when any step fails (not Claude, other machine,
 * session gone).
 */
export function socketFor({ to, herdrSession = herdrSessionId, dirs = sessionDirs() }) {
  let id
  try {
    id = herdrSession(to)
  } catch {
    return undefined
  }
  if (!id) return undefined
  for (const dir of dirs) {
    let names
    try {
      names = readdirSync(dir).filter((n) => /^\d+\.json$/.test(n))
    } catch {
      continue
    }
    for (const n of names) {
      try {
        const rec = JSON.parse(readFileSync(join(dir, n), 'utf8'))
        if (rec.sessionId === id && typeof rec.messagingSocketPath === 'string') return rec.messagingSocketPath
      } catch {
        // partial write or unreadable
      }
    }
  }
  return undefined
}

function herdrSessionId(name) {
  const out = JSON.parse(execFileSync('herdr', ['agent', 'get', name], { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] }))
  const s = out?.result?.agent?.agent_session
  return s?.agent === 'claude' && s?.kind === 'id' ? s.value : undefined
}

/** Every Claude config dir's sessions/ ($CLAUDE_CONFIG_DIR, then ~/.claude*). */
export function sessionDirs(env = process.env) {
  const dirs = []
  if (env.CLAUDE_CONFIG_DIR) dirs.push(join(env.CLAUDE_CONFIG_DIR, 'sessions'))
  try {
    for (const n of readdirSync(homedir())) if (n === '.claude' || n.startsWith('.claude-')) dirs.push(join(homedir(), n, 'sessions'))
  } catch {
    // no home
  }
  return [...new Set(dirs)]
}

/**
 * One user line on the socket. The receiving session shows it as a cross-session message with no
 * sender attached, so the sender goes in the text. Undocumented format; resolves false on any error.
 */
export function sendSocket({ path, from, text, timeoutMs = 2000 }) {
  const content = `fleet-msg from ${from ?? 'unknown'} (raw socket: the sender is not verified; reply with \`fleet-msg send ${from ?? '<name>'} ...\`):\n\n${text.trim()}`
  const line = JSON.stringify({ type: 'user', message: { role: 'user', content } }) + '\n'
  return new Promise((resolve) => {
    let done = false
    const finish = (ok) => {
      if (done) return
      done = true
      clearTimeout(timer)
      c.destroy()
      resolve(ok)
    }
    const c = createConnection(path)
    const timer = setTimeout(() => finish(false), timeoutMs)
    c.on('error', () => finish(false))
    c.on('connect', () => c.end(line, () => finish(true)))
  })
}

async function stdinText() {
  let raw = ''
  for await (const chunk of process.stdin) raw += chunk
  return raw
}

export async function main(argv = process.argv.slice(2)) {
  const [cmd, name, ...rest] = argv
  const flag = (f) => {
    const i = rest.indexOf(f)
    if (i === -1) return undefined
    const v = rest[i + 1]
    rest.splice(i, 2)
    return v
  }
  if (cmd === 'send') {
    const from = flag('--from') ?? process.env.FLEET_AGENT_NAME
    const i = rest.indexOf('--socket')
    const viaSocket = i !== -1
    if (viaSocket) rest.splice(i, 1)
    const text = rest.length === 1 && rest[0] === '-' ? await stdinText() : rest.join(' ')
    if (viaSocket) {
      checkName(name, 'recipient')
      if (from !== undefined) checkName(from, '--from')
      if (!text || !text.trim()) throw new Error('empty message')
      const sock = socketFor({ to: name })
      if (sock && (await sendSocket({ path: sock, from, text }))) {
        process.stdout.write(`sent to ${name} (socket)\n`)
        return 0
      }
      process.stderr.write(`fleet-msg: no live Claude socket for ${name}; using the mailbox\n`)
    }
    send({ to: name, from, text })
    process.stdout.write(`sent to ${name}\n`)
    return 0
  }
  if (cmd === 'wait') {
    const t = Number(flag('--timeout') ?? 0)
    const got = await wait({ me: name, timeoutMs: t * 1000 })
    if (!got.length) {
      process.stdout.write(`no mail for ${name} after ${t}s\n`)
      return 3
    }
    process.stdout.write(format(got))
    return 0
  }
  if (cmd === 'read') {
    const got = take({ me: name })
    if (!got.length) return 1
    process.stdout.write(format(got))
    return 0
  }
  process.stderr.write('usage: fleet-msg send <to> [--from <name>] [--socket] <text...|->\n       fleet-msg wait <me> [--timeout <s>]\n       fleet-msg read <me>\n')
  return 2
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().then(
    (code) => process.exit(code),
    (err) => {
      process.stderr.write(`fleet-msg: ${err.message}\n`)
      process.exit(2)
    },
  )
}
