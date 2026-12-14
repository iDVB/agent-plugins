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
 *     "rules": "docs/card-rules.md",                   optional: the shared rules text card templates point to
 *     "titlePrefix": "[{project}] ",                  optional (#309): the card's project in front of its title,
 *                                                  before the card-field prefixes; needs text after {project}
 *     "render": { "command": ["node", "tools/render-card.mjs"], "timeoutMs": 10000 }
 *                                                  optional (#309): `--card` JSON on stdin, the Markdown body on
 *                                                  stdout; extra card keys are allowed only with it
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
 * `board.titlePrefix` (#309): a template holding `{project}` once, written before the card-field prefixes. One line,
 * no backtick, at most TITLE_PREFIX_MAX long, with text after `{project}` so the name's end is clear. Null when unset.
 */
export function titlePrefixSettings(board = {}) {
  const t = board.titlePrefix
  if (t === undefined || t === null) return null
  const where = 'board.titlePrefix'
  if (typeof t !== 'string' || t.split('{project}').length !== 2 || /[\n\r`]/.test(t))
    throw new Error(`${where} must be one line holding {project} once, like "[{project}] "`)
  if (t.length > TITLE_PREFIX_MAX)
    throw new Error(`${where} is over ${TITLE_PREFIX_MAX} characters`)
  if (!t.split('{project}')[1].trim())
    throw new Error(
      `${where} needs text after {project} so the name's end is clear, like "[{project}] "`,
    )
  return t
}

/** The project prefix as a RegExp: any project-name text up to the text after `{project}` (any case and spacing). */
function projectPrefixRegExp(template) {
  const [before, after] = template.split('{project}')
  return new RegExp(
    `^\\s*${escapeRe(before.trim())}\\s*(@?[A-Za-z0-9][\\w .:/-]{0,59}?)\\s*${escapeRe(after.trim())}\\s*`,
    'i',
  )
}

/**
 * A title without its prefixes: the project prefix (`titlePrefix`, #309) and the title-prefix fields' (#300).
 * { title, values: { key: value } (the configured spelling), project? }. Without either the title comes back as it is.
 */
export function splitTitle(fields, title, titlePrefix = null) {
  const prefixed = Object.values(fields ?? {}).filter((f) => f.titlePrefix)
  let rest = String(title ?? '')
  const values = {}
  let project
  for (let again = true; again;) {
    again = false
    if (titlePrefix && project === undefined) {
      const m = projectPrefixRegExp(titlePrefix).exec(rest)
      if (m) {
        project = m[1]
        rest = rest.slice(m[0].length)
        again = true
      }
    }
    for (const f of prefixed) {
      if (values[f.key] !== undefined) continue
      const m = titlePrefixRegExp(f).exec(rest)
      if (!m) continue
      values[f.key] = f.options.find((o) => o.toLowerCase() === m[1].toLowerCase())
      rest = rest.slice(m[0].length)
      again = true
    }
  }
  return {
    title: prefixed.length || titlePrefix ? rest : String(title ?? ''),
    values,
    ...(project !== undefined ? { project } : {}),
  }
}

/**
 * The title `board file` writes: the bare title with the project prefix (`titlePrefix` and the project's name, #309)
 * first, then each title-prefix field's value (`values`). With nothing to add the title comes back as it is.
 */
export function prefixedTitle(fields, values, title, { titlePrefix = null, project = null } = {}) {
  const prefixed = Object.values(fields ?? {}).filter(
    (f) => f.titlePrefix && values[f.key] !== undefined,
  )
  const head = titlePrefix && project ? titlePrefix.replace('{project}', () => project) : ''
  if (!prefixed.length && !head) return String(title)
  const bare = splitTitle(fields, title, titlePrefix).title
  return (
    head +
    prefixed.map((f) => f.titlePrefix.replace('{value}', () => values[f.key])).join('') +
    bare
  )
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
 * A card from a form or tool (`--card f|-`) as an object: the keys above are read, strings only (labels a list of
 * strings; never a file path). Other keys are the form's own data, allowed only with `extraKeys` (`board.render`
 * set, #309), which gets the whole card; without it they are refused. Takes the JSON text or the parsed object.
 */
export function parseCard(json, { extraKeys = false } = {}) {
  let card = json
  if (typeof json === 'string')
    try {
      card = JSON.parse(json)
    } catch (err) {
      throw new Error(`--card is not JSON: ${err.message}`)
    }
  if (!card || typeof card !== 'object' || Array.isArray(card))
    throw new Error('--card must be a JSON object')
  const unknown = Object.keys(card).filter((k) => !CARD_KEYS.has(k))
  if (unknown.length && !extraKeys)
    throw new Error(
      `--card has keys board doesn't read: ${unknown.join(', ')} (reads: ${[...CARD_KEYS].join(', ')}; set board.render for a card with its own keys)`,
    )
  for (const k of CARD_KEYS)
    if (k !== 'labels' && card[k] !== undefined && card[k] !== null && typeof card[k] !== 'string')
      throw new Error(`--card ${k} must be a string`)
  if (
    card.labels !== undefined &&
    (!Array.isArray(card.labels) || card.labels.some((l) => typeof l !== 'string'))
  )
    throw new Error('--card labels must be a list of strings')
  return card
}

/** A card (`--card` JSON text or object, see parseCard) as `board file` flags. */
export function flagsFromCard(json, opts = {}) {
  const card = parseCard(json, opts)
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
  ])
    if (card[k] !== undefined && card[k] !== null) flags[flag] = card[k]
  if (card.labels !== undefined) flags.label = card.labels
  return flags
}

/** Whether a card has keys of its own (beyond the ones board reads), which only a renderer may take. */
export const hasExtraKeys = (card) => Object.keys(card ?? {}).some((k) => !CARD_KEYS.has(k))

export const RENDER_TIMEOUT_MS = 10_000
export const RENDER_TIMEOUT_MAX_MS = 60_000
/** The most a rendered body may hold (GitHub takes 65,536 characters; board adds its own lines after it). */
export const RENDER_MAX = 60_000

/**
 * `board.render` (#309): the repo command that turns a card into its Markdown body, the resolver's rules (argv, no
 * shell, from the repo root, a timeout). A plain argv list (or string) is the command. Null when unset.
 */
export function renderSettings(board = {}) {
  const raw = board.render
  if (raw === undefined || raw === null) return null
  const cmd = Array.isArray(raw) || typeof raw === 'string' ? raw : raw.command
  const argv = [cmd ?? []].flat().map(String)
  if (!argv.length || !argv[0]) throw new Error('board.render.command is empty')
  const t = Number(raw.timeoutMs ?? RENDER_TIMEOUT_MS)
  if (!Number.isFinite(t) || t <= 0)
    throw new Error('board.render.timeoutMs must be a positive number')
  return { argv, timeoutMs: Math.min(t, RENDER_TIMEOUT_MAX_MS) }
}

/** A renderer's output as the card body, or throws: a string, not blank, at most RENDER_MAX long. */
export function renderedBody(text) {
  if (typeof text !== 'string') throw new Error('board.render gave no text')
  const body = text.replace(/\s+$/, '')
  if (!body.trim()) throw new Error('board.render printed nothing')
  if (body.length > RENDER_MAX)
    throw new Error(`board.render printed over ${RENDER_MAX} characters`)
  return body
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

/** Markdown that embeds an uploaded screenshot. */
export function screenshotMarkdown(url) {
  return `![screenshot](${url})`
}
