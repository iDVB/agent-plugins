import fs from 'node:fs'
import path from 'node:path'

/**
 * Cards this agent session just wrote (claim, move, comment, verdict, land, hold), so its own watch doesn't
 * wake it for them. Keyed by session, so another agent in the same checkout still sees them. No session id
 * in the environment: nothing is recorded or skipped.
 */
export function sessionId(env = process.env) {
  const id =
    env.BOARD_SESSION_ID ||
    env.CLAUDE_CODE_SESSION_ID ||
    env.CODEX_SESSION_ID ||
    env.HERDR_PANE_ID ||
    ''
  return id.replace(/[^A-Za-z0-9._-]/g, '-') || null
}

export function ownWritesPath(root, env = process.env) {
  const id = sessionId(env)
  return id && root ? path.join(root, '.fleet/board/own', `${id}.json`) : null
}

export function readOwnWrites(file) {
  if (!file || !fs.existsSync(file)) return {}
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return {}
  }
}

/** Records now as the last time this session wrote each card. Entries older than a day are dropped. */
export function recordOwnWrites(file, numbers, now = new Date()) {
  if (!file || !numbers.length) return
  const cutoff = now.getTime() - 864e5
  const kept = Object.fromEntries(
    Object.entries(readOwnWrites(file)).filter(([, at]) => Date.parse(at) > cutoff),
  )
  for (const n of numbers) kept[Number(n)] = now.toISOString()
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(kept, null, 2) + '\n')
}

/** Whether `updatedAt` is explained by this session's own write to card `n` (within `slackMs` after it). */
export function isOwnWrite(own, n, updatedAt, slackMs = 15_000) {
  const at = own[n]
  return Boolean(at) && Date.parse(updatedAt) <= Date.parse(at) + slackMs
}
