/**
 * `board.resolver` (#293): a repo command that names a card's project from changed paths or a page URL.
 *
 *   "board": { "resolver": { "command": ["node", "tools/board-resolve.mjs"], "timeoutMs": 10000 } }
 *
 * Contract (fleet README, "Board resolver contract"): runs from the repo root without a shell, with `files <path>...`
 * or `url <url>` appended and the same request as JSON on stdin; prints one JSON object
 * `{ projects: [name | {name, label, option, reviewUrl}], files?: {path: name|null}, stage?, rule? }` and exits 0,
 * or `{ projects: [], needsPerson: "<reason>" }` to stop the call for a person (exit 2). Any failure returns
 * { ok: false, why }: the caller falls back to board.projects, or stops for a person with `fallback: false`.
 */
export const RESOLVER_TIMEOUT_MS = 10_000
export const RESOLVER_TIMEOUT_MAX_MS = 60_000
/**
 * A project name (#293, #300): 1–60 characters of letters, digits, space, `. _ : / -`, starting with a letter or
 * digit, or with one `@` before that (scoped package names like `@scope/name`). Names are data: never run, and kept in backticks wherever one is
 * written into a card or comment, so an `@` is never a mention.
 */
export const PROJECT_NAME = /^(?=.{1,60}$)@?[A-Za-z0-9][\w .:/-]*$/
export const TEXT_MAX = 200

/** A board call that stops for a person (exit 2): a resolver's `needsPerson`, or a failure with `fallback: false`. */
export class NeedsPersonError extends Error {
  constructor(reason) {
    super(reason)
    this.reason = reason
  }
}

/**
 * Resolver text (`needsPerson`, `rule`) as data: one line of the project-name characters (anything else becomes a
 * space, so never a backtick), at most TEXT_MAX long; null when nothing is left. A card gets it in backticks.
 */
export function resolverText(v) {
  if (typeof v !== 'string') return null
  const t = v
    .replace(/[^\w .:/@-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, TEXT_MAX)
    .trim()
  return t || null
}

/** The resolver settings, or null when none is set. A plain argv list (or string) is the command. */
export function resolverSettings(board = {}) {
  const raw = board.resolver
  if (raw === undefined || raw === null) return null
  const cmd = Array.isArray(raw) || typeof raw === 'string' ? raw : raw.command
  const argv = [cmd ?? []].flat().map(String)
  if (!argv.length || !argv[0]) throw new Error('board.resolver.command is empty')
  const t = Number(raw.timeoutMs ?? RESOLVER_TIMEOUT_MS)
  if (!Number.isFinite(t) || t <= 0)
    throw new Error('board.resolver.timeoutMs must be a positive number')
  return {
    argv,
    timeoutMs: Math.min(t, RESOLVER_TIMEOUT_MAX_MS),
    fallback: raw.fallback !== false,
  }
}
