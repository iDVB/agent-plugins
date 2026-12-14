/**
 * Markdown that GitHub's issue page does not show to the person reading it. A writer's `/approve` covers
 * only what the page showed them, so `cardVerdict` never lets an approval cover a body that holds any of
 * this.
 *
 * Fenced blocks opened at column 0, single-line code spans without `|`, and backslash escapes are read as
 * code; anything read less precisely than GitHub does is checked as prose, so a disagreement can only
 * refuse an approval, never let hidden text through.
 */

const INVISIBLE_CHARS =
  '\\u00AD\\u034F\\u061C\\u115F\\u1160\\u17B4\\u17B5\\u180B-\\u180F\\u200B\\u200C\\u200E\\u200F\\u202A-\\u202E' +
  '\\u2060-\\u2064\\u2066-\\u206F\\u3164\\uFE00-\\uFE0D\\uFEFF\\uFFA0\\uFFF0-\\uFFFB\\u{1D173}-\\u{1D17A}\\u{E0000}-\\u{E0FFF}'
// Zero-width joiner and emoji variation selectors (U+200D, U+FE0E, U+FE0F) are left alone: emoji use them.
const INVISIBLE = new RegExp(`[${INVISIBLE_CHARS}]`, 'u')
const INVISIBLE_ALL = new RegExp(`[${INVISIBLE_CHARS}]`, 'gu')

/** Fence info strings GitHub renders as a picture (diagram, map, model, formula) instead of showing the source. */
const RENDERED_FENCE = /^(mermaid|geojson|topojson|stl|math)\b/i
const OPEN_FENCE = /^(`{3,}|~{3,})(.*)$/
const ESCAPABLE = /[!-/:-@[-`{-~]/
const ESCAPE_PAIR = /\\[!-/:-@[-`{-~]/g
const SAFE_ENTITY = /^&(?:amp|lt|gt|quot|apos|nbsp|#39|#x27);$/i

function closingRun(line, from, n) {
  for (let k = from; k < line.length;) {
    if (line[k] !== '`') {
      k++
      continue
    }
    let m = 0
    while (line[k + m] === '`') m++
    if (m === n) return k
    k += m
  }
  return -1
}

/** One line as `text` and `code` tokens. Backslash escapes stay in the text token they belong to. */
function inlineTokens(line) {
  const tokens = []
  let text = ''
  let i = 0
  while (i < line.length) {
    if (line[i] === '\\' && ESCAPABLE.test(line[i + 1] ?? '')) {
      text += line.slice(i, i + 2)
      i += 2
      continue
    }
    if (line[i] !== '`') {
      text += line[i++]
      continue
    }
    let n = 0
    while (line[i + n] === '`') n++
    const end = closingRun(line, i + n, n)
    const content = end === -1 ? '' : line.slice(i + n, end)
    if (end === -1 || content.includes('|')) {
      text += line.slice(i, i + n)
      i += n
      continue
    }
    if (text) tokens.push({ type: 'text', value: text })
    text = ''
    tokens.push({ type: 'code', run: n, value: content })
    i = end + n
  }
  if (text) tokens.push({ type: 'text', value: text })
  return tokens
}

/** The text as blocks: `{ type: 'lines', lines: token[][] }` and `{ type: 'fence', char, info, lines }`. */
function blocks(text) {
  const lines = String(text ?? '').split(/\r\n|\n|\r/)
  const out = []
  let plain = []
  const flush = () => {
    if (plain.length) out.push({ type: 'lines', lines: plain.map(inlineTokens) })
    plain = []
  }
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(OPEN_FENCE)
    if (!m || (m[1][0] === '`' && m[2].includes('`'))) {
      plain.push(lines[i])
      continue
    }
    const close = new RegExp(`^ {0,3}${m[1][0] === '`' ? '`' : '~'}{${m[1].length},}[ \\t]*$`)
    let j = i + 1
    while (j < lines.length && !close.test(lines[j])) j++
    flush()
    out.push({ type: 'fence', char: m[1][0], info: m[2].trim(), lines: lines.slice(i + 1, j) })
    i = j
  }
  flush()
  return out
}

/**
 * What in `markdown` the issue page would not show, as short descriptions (empty when nothing is
 * hidden). Exact occurrences of each `allow` string are ignored, e.g. the board's own marks.
 */
export function hiddenText(markdown, { allow = [] } = {}) {
  let text = String(markdown ?? '')
  for (const a of allow) if (a) text = text.split(a).join(' ')
  const found = new Set()
  if (INVISIBLE.test(text)) found.add('invisible characters')
  for (const block of blocks(text)) {
    if (block.type === 'fence') {
      if (RENDERED_FENCE.test(block.info))
        found.add(`a rendered ${block.info.split(/\s/)[0].toLowerCase()} block`)
      continue
    }
    const raw = block.lines
      .map((l) => l.map((t) => (t.type === 'text' ? t.value : ' ')).join(''))
      .join('\n')
    const prose = raw.replace(ESCAPE_PAIR, ' ')
    if (prose.includes('<!--')) found.add('an HTML comment')
    if (/<[A-Za-z/?!]/.test(prose.replace(/<!--/g, ' '))) found.add('raw HTML')
    if (/\[[^\]]*\]:/.test(prose)) found.add('a link reference definition')
    if (/\]\(\s*[^\s)]+\s+["'(]/.test(prose)) found.add('a link title')
    if (/\$[^$]*\\[A-Za-z]/.test(prose)) found.add('LaTeX math')
    for (const entity of prose.match(/&(?:#\d+|#x[0-9a-f]+|[a-z][a-z0-9]*);/gi) ?? []) {
      if (!SAFE_ENTITY.test(entity)) found.add('an HTML entity')
    }
  }
  return [...found]
}

/** Text with invisible characters removed (titles and other plain-text fields). */
export function stripInvisible(text) {
  return String(text ?? '').replace(INVISIBLE_ALL, '')
}
