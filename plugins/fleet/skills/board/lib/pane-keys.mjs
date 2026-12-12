// Input for the /board watch pane: raw terminal bytes → tokens → actions. Pure, so it is tested without a TTY.
//
// Normal mode: ↑/↓ j/k scroll (one wheel notch can be several ↑/↓), PgUp/PgDn space/b, g/G Home/End,
// Tab/Shift-Tab or n/p move the selection between cards waiting on the person, y = yes to the selected card,
// r = reply box, m = mouse mode on/off, q / Ctrl+C quit. Reply box: typing, Backspace, Enter sends, Esc cancels.

const MOUSE = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])/
const CSI = /^\x1b\[[0-9;?]*[ -/]*[@-~]/
const SS3 = /^\x1bO./

/** Split a chunk into tokens: { key } for named keys, { ch } for printable text, { mouse } for SGR reports. */
export function tokenize(chunk) {
  const out = []
  let s = String(chunk)
  while (s.length) {
    let m
    if ((m = MOUSE.exec(s))) {
      out.push({
        mouse: { b: Number(m[1]), x: Number(m[2]), y: Number(m[3]), press: m[4] === 'M' },
      })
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
}
const CONTROL = {
  '\x03': 'ctrl-c',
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

/**
 * One chunk of input. ui: { selected, reply: null | { n, text }, mouse }. ctx: { needs, viewH }.
 * Returns { ui, actions }: { scroll: by } | { top } | { bottom } | { quit } | { reveal: n } |
 * { send: { n, text, kind } } | { mouse: on } | { click: { x, y } } | { redraw }.
 */
export function handleInput(ui, chunk, { needs = [], viewH = 20 } = {}) {
  ui = { ...ui, reply: ui.reply && { ...ui.reply } }
  if (!needs.includes(ui.selected)) ui.selected = needs[0] ?? null
  const actions = []
  let scroll = 0
  for (const t of tokenize(chunk)) {
    if (ui.reply) {
      if (t.key === 'esc' || t.key === 'ctrl-c') ui.reply = null
      else if (t.key === 'enter') {
        const text = ui.reply.text.trim()
        if (text) actions.push({ send: { n: ui.reply.n, text, kind: 'reply' } })
        ui.reply = null
      } else if (t.key === 'backspace') ui.reply.text = [...ui.reply.text].slice(0, -1).join('')
      else if (t.ch && [...ui.reply.text].length < MAX_REPLY) ui.reply.text += t.ch
      else if (t.mouse) continue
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
          ui.reply = { n: ui.selected, text: '' }
          actions.push({ redraw: true })
        }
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
