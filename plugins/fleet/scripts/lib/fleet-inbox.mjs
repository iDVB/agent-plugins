/**
 * Per-session fleet inbox (#685): a cheaper way into a *working* Claude session than its inbox socket.
 *
 * Claude Code wraps every socket line in ~110 tokens of its own peer-message text; a hook's additional context costs
 * ~15 (PreToolUse) to ~40 (Stop, which quotes the hook command). So for a target Herdr shows as working, fleet-msg
 * writes the message here, the receiver's existing fleet hooks drain it (herdr-input-guard before a shell command,
 * context-checkpoint at Stop), and a detached fallback posts it to the socket if nobody took it in FALLBACK_MS. The
 * socket stays the only way to wake an idle session.
 *
 * One file per message, `<inbox>/<session>/<monotonic ns>-<rand>.msg`. Taking one is a rename to `.taken`, which only one
 * process wins, so a hook and the fallback never both deliver it.
 */
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const FALLBACK_MS = 30_000
/** The first fleet version whose hooks drain the inbox; older receivers get the socket. */
export const INBOX_SINCE = '0.48.0'

const safe = (s) => String(s).replace(/[^\w.-]/g, '_')

export function inboxDir(session, env = process.env, home = homedir()) {
  return join(env.XDG_STATE_HOME || join(home, '.local', 'state'), 'fleet', 'inbox', safe(session))
}

/** Write one message for `session`; returns its path. */
export function enqueue({
  session,
  text,
  env = process.env,
  home = homedir(),
  clock = () => process.hrtime.bigint(),
}) {
  const dir = inboxDir(session, env, home)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  // the monotonic clock, not Date.now: two sends in one millisecond still drain in order
  const base = `${String(clock()).padStart(20, '0')}-${Math.random().toString(36).slice(2, 8)}`
  const tmp = join(dir, `${base}.tmp`)
  writeFileSync(tmp, text, { mode: 0o600 })
  const path = join(dir, `${base}.msg`)
  renameSync(tmp, path)
  return path
}

/** Take one message: its text, or null when someone else already took it. */
export function claim(path) {
  const taken = `${path}.taken`
  try {
    renameSync(path, taken)
  } catch {
    return null
  }
  try {
    return readFileSync(taken, 'utf8')
  } catch {
    return null
  } finally {
    rmSync(taken, { force: true })
  }
}

/** Take every waiting message for `session`, oldest first. Never throws. */
export function drain(session, env = process.env, home = homedir()) {
  if (!session) return []
  const dir = inboxDir(session, env, home)
  let names
  try {
    names = readdirSync(dir)
  } catch {
    return []
  }
  return names
    .filter((n) => n.endsWith('.msg'))
    .sort()
    .map((n) => claim(join(dir, n)))
    .filter(Boolean)
}

/** a >= b for dotted versions (`0.48.0`); false when either is missing. */
export function atLeast(a, b) {
  if (!a || !b) return false
  const x = String(a).split('.').map(Number)
  const y = String(b).split('.').map(Number)
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] || 0) - (y[i] || 0)
    if (d) return d > 0
  }
  return true
}
