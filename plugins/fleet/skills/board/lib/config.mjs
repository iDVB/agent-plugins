import fs from 'node:fs'
import path from 'node:path'

/**
 * The board settings from the nearest fleet.config.json:
 *
 *   "repo": "owner/name",
 *   "board": {
 *     "owner": "owner", "number": 1,                       the GitHub project (user or org)
 *     "status": { "todo": "Inbox", "landed": "On {stage}", "done": "Done" },   optional: key → option name (or
 *                                                          a list); `*` matches any text, `{stage}` the stage
 *                                                          `board land --stage` names (any text elsewhere)
 *     "skipLabels": ["agent:skip", "design"],              optional: agents skip cards carrying any of these
 *     "reporters": { "org": "my-org", "team": "triagers" }, optional: a team whose members' cards are trusted
 *     "holdLabel": "agent:hold",                           optional
 *     "unverifiedLabel": "fb:unverified"                   optional (string or list): a card carrying it was filed
 *                                                          for someone unverified (a form, through an App) and is
 *                                                          NOT TRUSTED whoever filed it, until a writer /approves it
 *   },
 *   "github": { "agentApp": { "name": "my-agent" } }       optional: the App whose comments are agent comments
 *
 * Status options are matched by name at run time; `status` only overrides the defaults in STATUS_NAMES.
 */
export function findConfig(start = process.cwd()) {
  for (let dir = path.resolve(start); ; dir = path.dirname(dir)) {
    const file = path.join(dir, 'fleet.config.json')
    if (fs.existsSync(file)) return { root: dir, config: JSON.parse(fs.readFileSync(file, 'utf8')) }
    if (dir === path.dirname(dir)) return { root: null, config: {} }
  }
}

export const HOLD_LABEL = 'agent:hold'

/** The statuses board commands use, and the option names each one matches on a board (any case). */
export const STATUS_NAMES = {
  todo: ['Todo', 'To do', 'Inbox', 'Backlog', 'New'],
  building: ['In Progress', 'Building', 'Doing'],
  landed: ['Landed', 'In review', 'Review', 'Ready for review', 'QA'],
  fixRequested: ['Fix requested', 'Needs fix', 'Reopened'],
  banked: ['Banked', 'Icebox', 'Later', 'Parked'],
  done: ['Done', 'Closed', 'Complete'],
}

/** When a board has no column for a status, the next one in its chain is used. */
export const STATUS_FALLBACK = {
  todo: ['todo'],
  building: ['building'],
  landed: ['landed', 'building'],
  fixRequested: ['fixRequested', 'todo'],
  banked: ['banked', 'todo'],
  done: ['done'],
}

/** The option names (patterns) that stand for status `key`: board.status's (a string or list), else the defaults. */
export function statusNames(key, overrides = {}) {
  const o = overrides?.[key]
  const list = (Array.isArray(o) ? o : o ? [o] : []).map(String).filter(Boolean)
  return list.length ? list : STATUS_NAMES[key]
}

/**
 * Whether option `name` matches status name `pattern` (any case): `*` is any text, `{stage}` is `vars.stage` when
 * given, else any text.
 */
export function statusNameMatches(pattern, name, vars = {}) {
  const re = String(pattern)
    .split(/(\*|\{stage\})/)
    .map((part) =>
      part === '*'
        ? '.*'
        : part === '{stage}'
          ? vars.stage
            ? String(vars.stage).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
            : '.+'
          : part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
    )
    .join('')
  return new RegExp(`^${re}$`, 'i').test(String(name ?? ''))
}

/** A label setting as a list: a string, a list of strings, or nothing. */
export function labelList(v) {
  return (Array.isArray(v) ? v : v ? [v] : []).map((l) => String(l).trim()).filter(Boolean)
}

export function boardSettings(config) {
  const b = config.board ?? {}
  return {
    repo: config.repo ?? null,
    owner: b.owner ?? (config.repo ? config.repo.split('/')[0] : null),
    number: b.number ?? null,
    url: b.url ?? null,
    status: b.status ?? {},
    reporters: b.reporters ?? null,
    holdLabel: b.holdLabel ?? HOLD_LABEL,
    skipLabels: labelList(b.skipLabels),
    unverifiedLabels: labelList(b.unverifiedLabel ?? b.unverifiedLabels),
    appName: config.github?.agentApp?.name ?? null,
  }
}

/**
 * The option for `want` (a status key or an option name) on a board whose Status options are
 * `options` ([{ id, name }]). Returns { key, id, name, fellBack } or throws with the board's options.
 */
export function statusOption(options, want, overrides = {}, vars = {}) {
  const byName = (name) => options.find((o) => o.name.toLowerCase() === String(name).toLowerCase())
  const direct = byName(want)
  if (direct)
    return {
      key: keyOf(options, direct.name, overrides) ?? want,
      id: direct.id,
      name: direct.name,
      fellBack: false,
    }
  const key = Object.keys(STATUS_NAMES).find((k) => k.toLowerCase() === String(want).toLowerCase())
  if (!key)
    throw new Error(
      `no status "${want}" (have: ${options.map((o) => o.name).join(', ')}; keys: ${Object.keys(STATUS_NAMES).join(', ')})`,
    )
  for (const k of STATUS_FALLBACK[key]) {
    for (const pattern of statusNames(k, overrides)) {
      const hit = options.find((o) => statusNameMatches(pattern, o.name, vars))
      if (hit) return { key: k, id: hit.id, name: hit.name, fellBack: k !== key }
    }
  }
  throw new Error(
    `the board has no column for ${key} (have: ${options.map((o) => o.name).join(', ')}); set board.status.${key} in fleet.config.json`,
  )
}

/** The status key an option name stands for, or null. */
export function keyOf(options, name, overrides = {}) {
  for (const k of Object.keys(STATUS_NAMES))
    if (statusNames(k, overrides).some((n) => statusNameMatches(n, name))) return k
  return null
}

/**
 * The project label for each file (the repo's label rule): the nearest package.json `name` without its
 * `@scope/`; under `plugins/<name>/`, the plugin's name; anything else `repo`. Returns the distinct labels.
 */
export function labelsForFiles(root, files) {
  const labels = new Set()
  for (const f of files) {
    const rel = path.relative(root, path.resolve(root, f))
    const parts = rel.split(path.sep)
    if (parts[0] === 'plugins' && parts.length > 2) {
      labels.add(parts[1])
      continue
    }
    let label = 'repo'
    for (
      let dir = path.dirname(path.resolve(root, rel));
      dir.startsWith(root) && dir !== root;
      dir = path.dirname(dir)
    ) {
      const pkg = path.join(dir, 'package.json')
      if (fs.existsSync(pkg)) {
        const name = JSON.parse(fs.readFileSync(pkg, 'utf8')).name
        if (name) label = name.replace(/^@[^/]+\//, '')
        break
      }
    }
    labels.add(label)
  }
  return [...labels]
}
