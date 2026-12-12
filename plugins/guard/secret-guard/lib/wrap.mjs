/**
 * Build the command that replaces the agent's original Bash command.
 *
 * All the interesting reasoning lives in ../run-filtered.mjs — this just quotes the
 * original command safely into a single argv element. Single-quote wrapping with the
 * standard '"'"' escape is POSIX and behaves identically in bash, zsh, dash and sh.
 */

export const MARK = '__SECRET_GUARD__'

/** POSIX single-quote one argument. */
export function shQuote(s) {
  return `'${String(s).replace(/'/g, `'"'"'`)}'`
}

/**
 * @param {string} command original command
 * @param {{ node: string, runner: string }} opts absolute paths (the Bash tool's PATH
 *   is not guaranteed to match the hook's)
 */
export function buildWrapper(command, { node, runner }) {
  return `${shQuote(node)} ${shQuote(runner)} ${shQuote(command)} # ${MARK}`
}

/**
 * The original command inside a wrapper this module built for the same node + runner, or null.
 * Anything else that merely contains MARK is an ordinary command.
 * @param {string} wrapped
 * @param {{ node: string, runner: string }} opts
 */
export function unwrap(wrapped, { node, runner }) {
  const prefix = `${shQuote(node)} ${shQuote(runner)} '`
  const suffix = `' # ${MARK}`
  if (!wrapped.startsWith(prefix) || !wrapped.endsWith(suffix)) return null
  const body = wrapped.slice(prefix.length, wrapped.length - suffix.length)
  // The body must be exactly one shQuote()d argument: no bare single quote except the escape.
  if (/'(?!"'"')/.test(body.replace(/'"'"'/g, ''))) return null
  return body.replace(/'"'"'/g, "'")
}
