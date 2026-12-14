import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

/**
 * Richer `board file` input, from fleet.config.json:
 *
 *   "board": {
 *     "cardFields": {                                  optional: --severity and --kind
 *       "severity": { "field": "Severity", "options": ["low", "high"], "labelPrefix": "severity:" },
 *       "kind": { "field": "Kind", "options": ["bug", "idea"] }
 *       // or, on a board with no such field or labels, the value as a title prefix (#300):
 *       // "severity": { "options": ["broken", "annoying"], "titlePrefix": "({value}) " }
 *     },
 *     "screenshots": { "command": ["node", "tools/upload.mjs"] },   optional: the repo's uploader; gets the
 *                                                  image path as its last argument, prints the image's https URL
 *     "rules": "docs/card-rules.md"                    optional: the shared rules text card templates point to
 *   }
 *
 * A card field sets the board's single-select `field` (when the board has it) and adds `labelPrefix` + value as
 * a label (when set). With `options`, other values are refused. With `titlePrefix` (a template holding `{value}`
 * once; needs `options`; not with `field` or `labelPrefix`) the value goes in front of the title instead, and the
 * duplicate check and `board list --json` compare titles without it.
 */
export const CARD_FIELD_FLAGS = ['severity', 'kind']
export const TITLE_PREFIX_MAX = 40

function titlePrefixSetting(key, f) {
  const t = f?.titlePrefix
  if (t === undefined || t === null) return null
  const where = `board.cardFields.${key}.titlePrefix`
  if (typeof t !== 'string' || t.split('{value}').length !== 2 || /[\n\r`]/.test(t))
    throw new Error(`${where} must be one line holding {value} once, like "({value}) "`)
  if (t.length > TITLE_PREFIX_MAX)
    throw new Error(`${where} is over ${TITLE_PREFIX_MAX} characters`)
  if (f.field || f.labelPrefix)
    throw new Error(`${where} replaces the field and label: drop field and labelPrefix`)
  if (![f.options ?? []].flat().length) throw new Error(`${where} needs options`)
  return t
}

export function cardFieldSettings(board = {}) {
  const out = {}
  for (const [key, f] of Object.entries(board.cardFields ?? {})) {
    const titlePrefix = titlePrefixSetting(key, f)
    out[key] = {
      key,
      field: f?.field ?? null,
      options: [f?.options ?? []].flat().map(String),
      labelPrefix: f?.labelPrefix ?? null,
      ...(titlePrefix ? { titlePrefix } : {}),
    }
  }
  return out
}

const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** The prefix a title-prefix field puts in front of a title, as a RegExp (any case, any spacing after it). */
function titlePrefixRegExp(f) {
  const [before, after] = f.titlePrefix.split('{value}')
  const values = [...f.options].sort((a, b) => b.length - a.length).map(escapeRe)
  return new RegExp(
    `^\\s*${escapeRe(before)}(${values.join('|')})${escapeRe(after.trimEnd())}\\s*`,
    'i',
  )
}

/**
 * A title without its title-prefix fields' prefixes: { title, values: { key: value } } (the configured spelling).
 * Without title-prefix fields the title comes back as it is.
 */
export function splitTitle(fields, title) {
  const prefixed = Object.values(fields ?? {}).filter((f) => f.titlePrefix)
  let rest = String(title ?? '')
  const values = {}
  for (let again = true; again;) {
    again = false
    for (const f of prefixed) {
      if (values[f.key] !== undefined) continue
      const m = titlePrefixRegExp(f).exec(rest)
      if (!m) continue
      values[f.key] = f.options.find((o) => o.toLowerCase() === m[1].toLowerCase())
      rest = rest.slice(m[0].length)
      again = true
    }
  }
  return { title: prefixed.length ? rest : String(title ?? ''), values }
}

/** The title `board file` writes: the bare title with each title-prefix field's value (`values`) in front. */
export function prefixedTitle(fields, values, title) {
  const prefixed = Object.values(fields ?? {}).filter(
    (f) => f.titlePrefix && values[f.key] !== undefined,
  )
  if (!prefixed.length) return String(title)
  const bare = splitTitle(fields, title).title
  return prefixed.map((f) => f.titlePrefix.replace('{value}', () => values[f.key])).join('') + bare
}

/** The value for a card field, checked against its options (any case; the configured spelling comes back). */
export function cardFieldValue(fields, key, value) {
  const f = fields[key]
  if (!f) throw new Error(`--${key} needs board.cardFields.${key} in fleet.config.json`)
  const v = String(value).trim()
  if (!v) throw new Error(`--${key} is empty`)
  if (!f.options.length) return v
  const hit = f.options.find((o) => o.toLowerCase() === v.toLowerCase())
  if (!hit) throw new Error(`--${key} "${v}" is not one of ${f.options.join(', ')}`)
  return hit
}

const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/
const CARD_KEYS = new Set([
  'title',
  'body',
  'labels',
  'type',
  'project',
  'severity',
  'kind',
  'filedFor',
  'filedVia',
  'status',
])

/**
 * A whole card from a form or tool (`--card f|-`), as `board file` flags. The JSON is the form's data: only
 * the keys above are read (never a file path), strings only.
 */
export function flagsFromCard(json) {
  let card
  try {
    card = JSON.parse(json)
  } catch (err) {
    throw new Error(`--card is not JSON: ${err.message}`)
  }
  if (!card || typeof card !== 'object' || Array.isArray(card))
    throw new Error('--card must be a JSON object')
  const unknown = Object.keys(card).filter((k) => !CARD_KEYS.has(k))
  if (unknown.length)
    throw new Error(
      `--card has keys board doesn't read: ${unknown.join(', ')} (reads: ${[...CARD_KEYS].join(', ')})`,
    )
  const str = (k) => {
    if (card[k] === undefined || card[k] === null) return undefined
    if (typeof card[k] !== 'string') throw new Error(`--card ${k} must be a string`)
    return card[k]
  }
  const flags = {}
  for (const [k, flag] of [
    ['title', 'title'],
    ['body', 'body'],
    ['type', 'type'],
    ['project', 'project'],
    ['severity', 'severity'],
    ['kind', 'kind'],
    ['filedFor', 'filed-for'],
    ['filedVia', 'filed-via'],
    ['status', 'status'],
  ]) {
    const v = str(k)
    if (v !== undefined) flags[flag] = v
  }
  if (card.labels !== undefined) {
    if (!Array.isArray(card.labels) || card.labels.some((l) => typeof l !== 'string'))
      throw new Error('--card labels must be a list of strings')
    flags.label = card.labels
  }
  return flags
}

/**
 * The Filed-via / Filed-for line (`land` hands a trusted card back to the Filed-for login). `via` is a name
 * (the form or tool); `for` a GitHub login.
 */
export function filedLine({ via, for: forLogin } = {}) {
  if (!via && !forLogin) return null
  const login = forLogin ? String(forLogin).replace(/^@/, '') : null
  if (login && !LOGIN.test(login))
    throw new Error(`--filed-for "${forLogin}" is not a GitHub login`)
  const name = via ? String(via).replace(/\s+/g, ' ').trim() : null
  if (name !== null && (!name || name.length > 80 || /[<>@`[\]]/.test(name)))
    throw new Error('--filed-via must be a short plain name (no <, >, @, `, [ or ])')
  return `Filed${name ? ` via ${name}` : ''}${login ? ` for @${login}` : ''}`
}

const IMAGE_EXT = ['.png', '.jpg', '.jpeg', '.gif', '.webp']
export const SCREENSHOT_MAX = 10 * 1024 * 1024
const UPLOAD_TIMEOUT_MS = 120_000

/**
 * Uploads a screenshot with the repo's own uploader (`board.screenshots.command`) and returns its URL. The
 * command runs from the repo root without a shell, the file's absolute path last; the last line it prints must be
 * an https URL. Nothing is sent to GitHub here.
 */
export function uploadScreenshot(board = {}, root, file, { run = spawnSync } = {}) {
  const cmd = board.screenshots?.command
  if (!cmd)
    throw new Error(
      '--screenshot is not configured: set board.screenshots.command in fleet.config.json (an uploader that prints the image URL)',
    )
  const argv = [cmd].flat().map(String)
  if (!argv.length || !argv[0]) throw new Error('board.screenshots.command is empty')
  const abs = path.resolve(file)
  const ext = path.extname(abs).toLowerCase()
  if (!IMAGE_EXT.includes(ext)) throw new Error(`--screenshot must be ${IMAGE_EXT.join(', ')}`)
  const stat = fs.statSync(abs, { throwIfNoEntry: false })
  if (!stat?.isFile()) throw new Error(`--screenshot ${file} is not a file`)
  if (stat.size > SCREENSHOT_MAX)
    throw new Error(`--screenshot is over ${SCREENSHOT_MAX / 1024 / 1024} MB`)
  const r = run(argv[0], [...argv.slice(1), abs], {
    cwd: root,
    encoding: 'utf8',
    timeout: UPLOAD_TIMEOUT_MS,
  })
  if (r.error || r.status !== 0)
    throw new Error(
      `screenshot upload failed (${r.error?.message ?? `exit ${r.status}`}): ${String(
        r.stderr ?? '',
      )
        .trim()
        .split('\n')
        .pop()}`,
    )
  const url = String(r.stdout ?? '')
    .trim()
    .split('\n')
    .pop()
    ?.trim()
  if (!/^https:\/\/[^\s()<>]+$/.test(url ?? ''))
    throw new Error('the screenshot uploader did not print an https URL as its last line')
  return url
}

/** Markdown that embeds an uploaded screenshot. */
export function screenshotMarkdown(url) {
  return `![screenshot](${url})`
}
