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
 *     },
 *     "screenshots": { "command": ["node", "tools/upload.mjs"] },   optional: the repo's uploader; gets the
 *                                                  image path as its last argument, prints the image's https URL
 *     "rules": "docs/card-rules.md"                    optional: the shared rules text card templates point to
 *   }
 *
 * A card field sets the board's single-select `field` (when the board has it) and adds `labelPrefix` + value as
 * a label (when set). With `options`, other values are refused.
 */
export const CARD_FIELD_FLAGS = ['severity', 'kind']

export function cardFieldSettings(board = {}) {
  const out = {}
  for (const [key, f] of Object.entries(board.cardFields ?? {}))
    out[key] = {
      key,
      field: f?.field ?? null,
      options: [f?.options ?? []].flat().map(String),
      labelPrefix: f?.labelPrefix ?? null,
    }
  return out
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
