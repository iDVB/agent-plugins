// Input for the /board watch pane: raw terminal bytes → tokens → actions. Pure, so it is tested without a TTY.
//
// Normal mode: ↑/↓ j/k scroll (one wheel notch can be several ↑/↓), PgUp/PgDn space/b, g/G Home/End,
// Tab/Shift-Tab or n/p move the selection between cards waiting on the person, y = yes to the selected card,
// r = reply box, m = mouse mode on/off, q / Ctrl+C quit. Reply box: typing, pasting, Backspace, Enter sends, Esc
// cancels; on a question (#687) Ctrl+V adds the clipboard image.

export const PASTE_START = '\x1b[200~'
export const PASTE_END = '\x1b[201~'
/** kitty keyboard protocol (the pane asks for it, #687): `CSI code ; mods u`, mods = 1 + shift 1 | alt 2 | ctrl 4 | super 8. */
const CSI_U = /^\x1b\[(\d+)(?:;(\d+))?u/

function csiU(code, mods) {
  const m = mods - 1
  const shift = m & 1
  const alt = m & 2
  const ctrl = m & 4
  const cmd = m & 8
  if (code === 13) return { key: shift || alt ? 'newline' : 'enter' }
  if (code === 27) return { key: 'esc' }
  if (code === 9) return { key: shift ? 'backtab' : 'tab' }
  if (code === 127 || code === 8) return { key: cmd ? 'kill-bol' : 'backspace' }
  if (ctrl) {
    const named = { 99: 'ctrl-c', 97: 'bol', 101: 'eol', 117: 'kill-bol', 118: 'ctrl-v' }[code]
    return named ? { key: named } : { key: 'unknown' }
  }
  // Cmd+V under the kitty protocol comes to the pane instead of the terminal's own paste (seen in Herdr)
  if (cmd) return { key: code === 118 ? 'cmd-v' : 'unknown' }
  if (alt && (code === 98 || code === 102)) return { key: code === 98 ? 'word-left' : 'word-right' }
  const ch = String.fromCodePoint(code)
  return { ch: shift ? ch.toUpperCase() : ch }
}

const MOUSE = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])/
const CSI = /^\x1b\[[0-9;?]*[ -/]*[@-~]/
const SS3 = /^\x1bO./

/** Split a chunk into tokens: { key } for named keys, { ch } for printable text, { mouse } for SGR reports. */
export function tokenize(chunk) {
  const out = []
  let s = String(chunk)
  while (s.length) {
    let m
    if (s.startsWith(PASTE_START)) {
      // bracketed paste (#687): one token, so a pasted newline never sends the box
      const end = s.indexOf(PASTE_END)
      const body = end < 0 ? s.slice(PASTE_START.length) : s.slice(PASTE_START.length, end)
      out.push({ paste: body })
      m = [end < 0 ? s : s.slice(0, end + PASTE_END.length)]
    } else if (s.startsWith('\x1bb') || s.startsWith('\x1bf')) {
      // Option+←/→ as macOS terminals send them by default
      m = [s.slice(0, 2)]
      out.push({ key: s[1] === 'b' ? 'word-left' : 'word-right' })
    } else if (s.startsWith('\x1b\r')) {
      // Shift+Enter as terminals set up for Claude Code send it (ESC CR); CSI-u and modifyOtherKeys forms are in NAMED
      m = ['\x1b\r']
      out.push({ key: 'newline' })
    } else if ((m = MOUSE.exec(s))) {
      out.push({
        mouse: { b: Number(m[1]), x: Number(m[2]), y: Number(m[3]), press: m[4] === 'M' },
      })
    } else if ((m = CSI_U.exec(s))) {
      out.push(csiU(Number(m[1]), Number(m[2] || 1)))
    } else if ((m = CSI.exec(s)) || (m = SS3.exec(s))) {
      out.push({ key: NAMED[m[0]] ?? 'unknown' })
    } else if (s[0] === '\x1b') {
      m = ['\x1b']
      out.push({ key: 'esc' })
    } else {
      m = [s[0]]
      const k = CONTROL[s[0]]
      if (k) out.push({ key: k })
      else if (s[0] >= ' ') out.push({ ch: s[0] })
    }
    s = s.slice(m[0].length)
  }
  return out
}

const NAMED = {
  '\x1b[A': 'up',
  '\x1bOA': 'up',
  '\x1b[B': 'down',
  '\x1bOB': 'down',
  '\x1b[5~': 'pgup',
  '\x1b[6~': 'pgdn',
  '\x1b[H': 'home',
  '\x1b[1~': 'home',
  '\x1bOH': 'home',
  '\x1b[F': 'end',
  '\x1b[4~': 'end',
  '\x1bOF': 'end',
  '\x1b[Z': 'backtab',
  '\x1b[13;2u': 'newline',
  '\x1b[C': 'right',
  '\x1bOC': 'right',
  '\x1b[D': 'left',
  '\x1bOD': 'left',
  '\x1b[1;3C': 'word-right',
  '\x1b[1;3D': 'word-left',
  '\x1b[1;9C': 'eol',
  '\x1b[1;9D': 'bol',
  '\x1b[1;2C': 'eol',
  '\x1b[1;2D': 'bol',
  '\x1b[27;2;13~': 'newline',
}
const CONTROL = {
  '\x03': 'ctrl-c',
  '\x16': 'ctrl-v',
  '\x01': 'bol',
  '\x05': 'eol',
  '\x15': 'kill-bol',
  '\t': 'tab',
  '\r': 'enter',
  '\n': 'enter',
  '\x7f': 'backspace',
  '\b': 'backspace',
}

export const MAX_REPLY = 500

/** The selection after moving `by` among `needs` (card numbers in screen order); wraps around. */
export function moveSelection(needs, selected, by) {
  if (!needs.length) return null
  const i = needs.indexOf(selected)
  if (i < 0) return by < 0 ? needs[needs.length - 1] : needs[0]
  return needs[(((i + by) % needs.length) + needs.length) % needs.length]
}

const IMAGE = /\.(png|jpe?g|gif|webp|heic|tiff?)$/i

/**
 * The image files a paste names (#687), when the whole paste is one or more image paths, as a terminal pastes a file
 * copied in Finder or CleanShot or dropped on it (spaces escaped with `\`, or quoted); else []. The pane checks they
 * exist.
 */
export function imagePaths(paste) {
  const out = []
  const re = /'([^']+)'|"([^"]+)"|((?:\\.|[^\s\\])+)/g
  const text = String(paste).trim()
  if (!text) return []
  // every non-space run is a token, so each one has to be an image path
  let m
  while ((m = re.exec(text))) {
    const p = m[1] ?? m[2] ?? m[3].replace(/\\(.)/g, '$1')
    if (!(p.startsWith('/') || p.startsWith('~/')) || !IMAGE.test(p)) return []
    out.push(p)
  }
  return out
}

const atBackslash = (r) => {
  const cs = [...r.text]
  const at = r.cursor ?? cs.length
  return at > 0 && cs[at - 1] === '\\'
}

/**
 * The reply box's editing (#687), on code points, with a cursor (`cursor`, default the end): typing and pasting insert
 * at it; ←/→ move a character, Option+←/→ a word, Cmd+←/→ (Ctrl+A/E, Home/End) to the start or end of the line;
 * Backspace deletes back, Cmd+Delete (Ctrl+U) to the start of the line; Shift+Enter, or `\` then Enter, a new line.
 */
export function editBox(reply, t) {
  const cs = [...reply.text]
  let at = Math.min(reply.cursor ?? cs.length, cs.length)
  const lineStart = () => {
    let i = at
    while (i > 0 && cs[i - 1] !== '\n') i--
    return i
  }
  const lineEnd = () => {
    let i = at
    while (i < cs.length && cs[i] !== '\n') i++
    return i
  }
  const insert = (str) => {
    const add = [...str].slice(0, Math.max(0, MAX_REPLY - cs.length))
    cs.splice(at, 0, ...add)
    at += add.length
  }
  const word = (dir) => {
    let i = at
    const isW = (ch) => /[\p{L}\p{N}_]/u.test(ch ?? '')
    if (dir < 0) {
      while (i > 0 && !isW(cs[i - 1])) i--
      while (i > 0 && isW(cs[i - 1])) i--
    } else {
      while (i < cs.length && !isW(cs[i])) i++
      while (i < cs.length && isW(cs[i])) i++
    }
    return i
  }
  switch (t.key) {
    case 'newline':
      insert('\n')
      break
    case 'enter': // only reached after a backslash: it becomes the new line
      cs.splice(at - 1, 1)
      at--
      insert('\n')
      break
    case 'backspace':
      if (at > 0) cs.splice(--at, 1)
      break
    case 'kill-bol': {
      const from = lineStart()
      // at the very start of a line, join it to the one above, as a text field does
      if (from === at && at > 0) cs.splice(--at, 1)
      else {
        cs.splice(from, at - from)
        at = from
      }
      break
    }
    case 'left':
      at = Math.max(0, at - 1)
      break
    case 'right':
      at = Math.min(cs.length, at + 1)
      break
    case 'word-left':
      at = word(-1)
      break
    case 'word-right':
      at = word(1)
      break
    case 'home':
    case 'bol':
      at = lineStart()
      break
    case 'end':
    case 'eol':
      at = lineEnd()
      break
    default:
      if (t.paste !== undefined) insert(t.paste.replace(/\r\n?/g, '\n'))
      else if (t.ch) insert(t.ch)
  }
  return { ...reply, text: cs.join(''), cursor: at }
}

/**
 * One chunk of input. ui: { selected, reply: null | { n, text }, mouse }. ctx: { needs, viewH }.
 * Returns { ui, actions }: { scroll: by } | { top } | { bottom } | { quit } | { reveal: n } |
 * { send: { n, text, kind } } | { mouse: on } | { click: { x, y } } | { redraw }.
 */
export function handleInput(ui, chunk, { needs = [], viewH = 20, drafts = {} } = {}) {
  ui = { ...ui, reply: ui.reply && { ...ui.reply } }
  if (!needs.includes(ui.selected)) ui.selected = needs[0] ?? null
  const actions = []
  let scroll = 0
  for (const t of tokenize(chunk)) {
    if (ui.reply) {
      if (t.key === 'esc' || t.key === 'ctrl-c') ui.reply = null
      else if (t.key === 'enter' && !atBackslash(ui.reply)) {
        const text = ui.reply.text.trim()
        // a question (#687) keeps a draft; an empty Enter on one removes its draft
        if (text || typeof ui.reply.n === 'string') actions.push({ send: { n: ui.reply.n, text, kind: 'reply' } })
        ui.reply = null
      } else if ((t.key === 'ctrl-v' || t.key === 'cmd-v') && typeof ui.reply.n === 'string')
        actions.push({ pasteImage: ui.reply.n, text: t.key === 'cmd-v' })
      else if (t.paste !== undefined && typeof ui.reply.n === 'string' && imagePaths(t.paste).length)
        // pasted image files become [Image #N] in the answer, as in the prompt; the pane copies them
        actions.push({ attach: { n: ui.reply.n, paths: imagePaths(t.paste) } })
      else if (t.mouse) continue
      else ui.reply = editBox(ui.reply, t)
      actions.push({ redraw: true })
      continue
    }
    if (t.mouse) {
      if (t.mouse.b === 64) scroll -= 3
      else if (t.mouse.b === 65) scroll += 3
      else if (t.mouse.press && (t.mouse.b & 3) === 0 && t.mouse.b < 32)
        actions.push({ click: { x: t.mouse.x, y: t.mouse.y } })
      continue
    }
    const k = t.key ?? t.ch
    switch (k) {
      case 'q':
      case 'ctrl-c':
        return { ui, actions: [...actions, { quit: true }] }
      case 'up':
      case 'k':
        scroll--
        break
      case 'down':
      case 'j':
        scroll++
        break
      case 'pgup':
      case 'b':
        scroll -= viewH - 1
        break
      case 'pgdn':
      case ' ':
        scroll += viewH - 1
        break
      case 'home':
      case 'g':
        scroll = 0
        actions.push({ top: true })
        break
      case 'end':
      case 'G':
        scroll = 0
        actions.push({ bottom: true })
        break
      case 'tab':
      case 'n':
      case 'backtab':
      case 'p': {
        const next = moveSelection(needs, ui.selected, k === 'backtab' || k === 'p' ? -1 : 1)
        if (next !== null) {
          ui.selected = next
          actions.push({ reveal: next })
        }
        break
      }
      case 'y':
        if (ui.selected !== null)
          actions.push({ send: { n: ui.selected, text: 'yes', kind: 'yes' } })
        break
      case 'r':
        if (ui.selected !== null) {
          ui.reply = { n: ui.selected, text: drafts[ui.selected] ?? '' }
          actions.push({ redraw: true })
        }
        break
      case 'S':
      case 's':
      case 'enter':
        // #687: send every drafted question answer at once; questions without a draft stay
        actions.push({ submit: true })
        break
      case 'm':
        ui.mouse = !ui.mouse
        actions.push({ mouse: ui.mouse })
        break
      default:
    }
  }
  if (scroll) actions.unshift({ scroll })
  return { ui, actions }
}

/**
 * What a click at screen (x, y), 1-based, hits. hits: [{ line, from, to, action, n, url }] in body lines
 * (columns 0-based, `to` exclusive); the body starts on screen row `bodyRow` and shows from line `top`.
 */
export function hitTest(hits, { x, y }, { top, bodyRow = 2, viewH }) {
  const row = y - bodyRow
  if (row < 0 || (viewH !== undefined && row >= viewH)) return null
  const line = top + row
  const col = x - 1
  return hits.find((h) => h.line === line && col >= h.from && col < h.to) ?? null
}

/** Only web links open: card URLs come from an agent-written state file. */
export const safeUrl = (url) =>
  /^https?:\/\/[^\s]+$/i.test(String(url ?? '')) ? String(url) : null
