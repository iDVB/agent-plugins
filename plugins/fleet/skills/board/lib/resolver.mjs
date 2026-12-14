import { spawnSync } from 'node:child_process'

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

function parseOutput(stdout) {
  const text = String(stdout ?? '').trim()
  const tries = [
    text,
    text
      .split('\n')
      .filter((l) => l.trim())
      .pop() ?? '',
  ]
  for (const t of tries) {
    try {
      const v = JSON.parse(t)
      if (v && typeof v === 'object' && !Array.isArray(v)) return v
    } catch {}
  }
  return null
}

const bad = (why) => ({ ok: false, why })

function cleanProject(p) {
  const o = typeof p === 'string' ? { name: p } : p
  if (!o || typeof o !== 'object' || typeof o.name !== 'string') return null
  const out = { name: o.name }
  for (const k of ['label', 'option', 'reviewUrl'])
    if (o[k] !== undefined && o[k] !== null) {
      if (typeof o[k] !== 'string') return null
      out[k] = o[k]
    }
  for (const k of ['name', 'label', 'option'])
    if (out[k] !== undefined && !PROJECT_NAME.test(out[k])) return null
  if (out.reviewUrl !== undefined && !/^https:\/\/[^\s]+$/.test(out.reviewUrl)) return null
  return out
}

/**
 * Runs the resolver for `{ files: [...] }` or `{ url }`. Returns
 * { ok: true, projects: [{name, label?, option?, reviewUrl?}], files: {path: name|null}, stage } or { ok: false, why }.
 */
export function runResolver(resolver, root, request, { run = spawnSync } = {}) {
  const args =
    request.url !== undefined ? ['url', String(request.url)] : ['files', ...request.files]
  let r
  try {
    r = run(resolver.argv[0], [...resolver.argv.slice(1), ...args], {
      cwd: root,
      encoding: 'utf8',
      input: JSON.stringify(request),
      timeout: resolver.timeoutMs,
      killSignal: 'SIGKILL',
      maxBuffer: 4 * 1024 * 1024,
    })
  } catch (err) {
    return bad(err.message)
  }
  if (r.error?.code === 'ETIMEDOUT' || (r.signal && r.status === null))
    return bad(`timed out after ${resolver.timeoutMs} ms`)
  if (r.error) return bad(r.error.message)
  if (r.status !== 0) {
    const last = String(r.stderr ?? '')
      .trim()
      .split('\n')
      .pop()
    return bad(`exit ${r.status}${last ? `: ${last.slice(0, 200)}` : ''}`)
  }
  const out = parseOutput(r.stdout)
  if (!out) return bad('no JSON object on stdout')
  if (out.needsPerson !== undefined && out.needsPerson !== null) {
    const reason = resolverText(out.needsPerson)
    return { ok: true, needsPerson: reason ?? 'the resolver asks for a person' }
  }
  if (!Array.isArray(out.projects)) return bad('no "projects" list')
  const projects = []
  for (const p of out.projects) {
    const c = cleanProject(p)
    if (!c) return bad(`bad project ${JSON.stringify(p)?.slice(0, 80)}`)
    if (!projects.some((x) => x.name === c.name)) projects.push(c)
  }
  const files = {}
  if (out.files !== undefined) {
    if (!out.files || typeof out.files !== 'object' || Array.isArray(out.files))
      return bad('"files" is not an object')
    for (const [f, name] of Object.entries(out.files)) {
      if (name === null) {
        files[f] = null
        continue
      }
      if (typeof name !== 'string' || !PROJECT_NAME.test(name)) return bad(`bad project for ${f}`)
      files[f] = name
      if (!projects.some((x) => x.name === name)) projects.push({ name })
    }
  }
  let stage = null
  if (out.stage !== undefined && out.stage !== null) {
    if (typeof out.stage !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9-]{0,62}$/.test(out.stage))
      return bad('bad "stage"')
    stage = out.stage
  }
  return { ok: true, projects, files, stage, rule: resolverText(out.rule) }
}
