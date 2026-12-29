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
  ext = '.msg',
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
  const path = join(dir, `${base}${ext}`)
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

/**
 * Take every waiting item for `session`, oldest first, as the lines to show: `.msg` as written, `.ans` (a pane answer
 * to a coordinator question, #687) only after its signature checks out. Never throws.
 */
export async function drain(session, env = process.env, home = homedir()) {
  if (!session) return []
  const dir = inboxDir(session, env, home)
  let names
  try {
    names = readdirSync(dir)
  } catch {
    return []
  }
  const items = names.filter((n) => n.endsWith('.msg') || n.endsWith('.ans')).sort()
  if (!items.length) return []
  let check = null
  if (items.some((n) => n.endsWith('.ans'))) {
    try {
      const [{ answerLine }, { readPublicKey }] = await Promise.all([
        import('../../skills/board/lib/questions.mjs'),
        import('../../skills/board/lib/replies.mjs'),
      ])
      const key = readPublicKey(home)
      check = (raw) => answerLine(raw, { publicKey: key })
    } catch {
      check = () => 'UNTRUSTED pane answer (could not check it): not acted on; ask the person in chat'
    }
  }
  const out = []
  for (const n of items) {
    const text = claim(join(dir, n))
    // only a checked answer may say ⟦you⟧: a message can't pass itself off as the person
    if (!text) continue
    // an .ans file holds one checked answer per line: the pane sends drafts as a batch (#687)
    if (n.endsWith('.ans')) out.push(...text.split('\n').filter((l) => l.trim()).map(check))
    else out.push(text.replaceAll('⟦you⟧', '[you]'))
  }
  return out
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
