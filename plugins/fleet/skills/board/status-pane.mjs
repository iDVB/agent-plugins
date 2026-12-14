#!/usr/bin/env node
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { handleInput, hitTest, safeUrl } from './lib/pane-keys.mjs'
import { loadPrivateKey, repliesPath, signReply, unsignedReply } from './lib/replies.mjs'

import { configRepo } from './repo.mjs'

// The /board watch pane: renders a JSON state file (see references/watch.md → State file schema) and answers cards.
//   node status-pane.mjs <state.json> [--every 60] [--no-refresh]   full-screen pane; redraws when the file changes
//   node status-pane.mjs --print <state.json>   the same board once, as Markdown, for chat outside Herdr
// The full-screen pane starts refresh.mjs as a child (every 60 s, `--every <s>`; `--no-refresh` skips it), so the
// card list stays current from GitHub with no model in the loop.
// Keys: wheel, ↑/↓ or j/k, PgUp/PgDn or space/b, g/Home, G/End scroll; Tab/Shift-Tab or n/p select a card that
// waits on you; y = yes; r = reply box (Enter sends, Esc cancels); m = mouse mode ([yes]/[reply] buttons, #n links
// open from the pane); q or Ctrl+C quits. An answer is posted as your GitHub comment and appended, signed, to
// `<state>.replies.jsonl` for the watch.

const ESC = '\x1b'
const link = (url, text) => `${ESC}]8;;${url}${ESC}\\${text}${ESC}]8;;${ESC}\\`
const c = (code, s) => `${ESC}[${code}m${s}${ESC}[0m`

const MD = /\[([^\]]*)\]\(([^)]*)\)/g
const visible = (s) => s.replace(MD, '$1').replace(/`/g, '')
const styled = (s) =>
  s.replace(MD, (_, t, u) => c('4;36', link(u, t))).replace(/`([^`]*)`/g, (_, t) => c('35', t))

const issueUrl = (data, card, n = card.n, repo) =>
  card.url ?? `${(data.issueBase ?? `https://github.com/${repo()}/issues`).replace(/\/$/, '')}/${n}`

function wrap(text, width, indent) {
  const words = String(text).match(/\[[^\]]*\]\([^)]*\)|\S+/g) ?? []
  const lines = []
  let line = ''
  for (const w of words) {
    const next = line ? line + ' ' + w : w
    if (line && visible(next).length > width - indent) {
      lines.push(line)
      line = w
    } else line = next
  }
  if (line) lines.push(line)
  return lines.map((l, i) => (i ? ' '.repeat(indent) : '') + styled(l)).join('\n')
}

/** Plain text in lines of at most `max` characters, broken at spaces; a word longer than a line is cut. */
export function wrapPlain(text, max) {
  const lines = []
  let line = ''
  for (let w of String(text).split(/\s+/).filter(Boolean)) {
    while (w.length > max) {
      if (line) lines.push(line)
      line = ''
      lines.push(w.slice(0, max))
      w = w.slice(max)
    }
    if (!w) continue
    if (line && line.length + 1 + w.length > max) {
      lines.push(line)
      line = w
    } else line = line ? `${line} ${w}` : w
  }
  if (line || !lines.length) lines.push(line)
  return lines
}

/**
 * A card's first lines: `#n title  status · label`, wrapped to `width`. Title lines after the first are indented under
 * the title; the dim status part follows the last title line when it fits, else gets its own line(s) at that indent.
 * Two columns are kept for the selected highlight (` title `), so selecting a card never reflows the page.
 */
export function cardLines({ num = '', title = '', board = '', isSel = false, width }) {
  const indent = num ? num.length + 1 : 0
  const room = Math.max(10, width - indent - 2)
  const titles = wrapPlain(title, room)
  const lines = titles.map((t, i) => ({
    pad: i ? ' '.repeat(indent) : '',
    text: isSel ? c('1;7', ` ${t} `) : c('1', t),
    len: indent + t.length + (isSel ? 2 : 0),
  }))
  if (board) {
    const last = lines[lines.length - 1]
    if (last.len + 2 + board.length <= width) last.text += c('2', `  ${board}`)
    else
      for (const b of wrapPlain(board, Math.max(10, width - indent)))
        lines.push({ pad: ' '.repeat(indent), text: c('2', b) })
  }
  return lines.map((l) => l.pad + l.text)
}

/** The board text under a status sub-header: the status is already said, so only label and assignees stay. */
export const boardRest = (t, sub) =>
  sub && t.status && t.board?.startsWith(t.status)
    ? t.board.slice(t.status.length).replace(/^ · /, '')
    : (t.board ?? '')

export function printBoard(data, repo) {
  const out = [`**${data.title ?? 'Test cards'}** · updated ${data.updated ?? ''}`, '']
  for (const group of data.groups ?? []) {
    out.push(`**${group.title}**`)
    if (!(group.cards ?? []).length) out.push(`_${group.empty ?? 'Nothing here.'}_`)
    let status
    for (const t of group.cards ?? []) {
      if (group.byStatus && (t.status ?? '') !== status) {
        status = t.status ?? ''
        out.push(`_${status || 'Not on the board'}_`)
      }
      out.push(
        `- ${t.n ? `[#${t.n}](${issueUrl(data, t, t.n, repo)}) ` : ''}${t.title ?? ''}${t.board ? ` · ${t.board}` : ''}`,
      )
      if (t.cards?.length)
        out.push(`  ${t.cards.map((n) => `[#${n}](${issueUrl(data, {}, n, repo)})`).join(' ')}`)
      if (t.where) out.push(`  ${t.where}`)
      if (t.need) out.push(`  **YOU:** ${t.need}`)
      if (t.need && t.rec) out.push(`  Recommend: ${t.rec}`)
      if (t.replied) out.push(`  ↩ ${t.replied}`)
      for (const s of t.steps ?? []) out.push(`  - ${s}`)
    }
    out.push('')
  }
  return out.join('\n')
}

/** Cards that wait on the person (a `need` and a number), in screen order. */
export const needCards = (data) =>
  (data.groups ?? [])
    .flatMap((g) => (g.cards ?? []).filter((t) => t && t.n && t.need))
    .map((t) => t.n)

/**
 * The page as physical lines (auto-wrap is off, so a line wider than the pane is clipped), plus where each card
 * starts (`anchors`) and what a click hits (`hits`, body lines and 0-based columns).
 * opts: { width, selected, mouse, sent: { [n]: { text, state, error } }, repo() }
 */
export function buildPage(
  data,
  { width, selected = null, mouse = false, sent = {}, repo = () => 'owner/repo' },
) {
  const name = String(data.title ?? 'Test cards').slice(0, width)
  const when = `  updated ${data.updated ?? ''}`.slice(0, Math.max(0, width - name.length))
  const header = c('1', name) + c('2', when)
  const body = ['']
  const anchors = {}
  const hits = []
  const push = (...lines) => {
    for (const l of lines) body.push(...String(l).split('\n'))
  }
  for (const group of data.groups ?? []) {
    const color = group.color ?? '1;37'
    const label = ` ${group.title} `
    push(c(`${color};7`, label + ' '.repeat(Math.max(0, width - label.length))), '')
    if (!(group.cards ?? []).length) push(c('2', `  ${group.empty ?? 'Nothing here.'}`), '')
    let status
    for (const t of group.cards ?? []) {
      if (group.byStatus && (t.status ?? '') !== status) {
        status = t.status ?? ''
        const n = group.cards.filter((x) => (x.status ?? '') === status).length
        push(
          c(`${color};4`, (status || 'Not on the board').slice(0, width - 6)) + c('2', ` (${n})`),
          '',
        )
      }
      const isSel = Boolean(t.n && t.need && t.n === selected)
      const num = t.n ? `#${t.n}` : ''
      const lines = cardLines({
        num,
        title: t.title ?? '',
        board: boardRest(t, group.byStatus),
        isSel,
        width,
      })
      if (t.n) {
        const url = issueUrl(data, t, t.n, repo)
        anchors[t.n] = body.length
        hits.push({ line: body.length, from: 0, to: num.length, action: 'open', n: t.n, url })
        lines[0] = c('1;36', link(url, num)) + ' ' + lines[0]
      }
      push(...lines)
      if (t.cards?.length)
        push(
          '  ' +
            wrap(t.cards.map((n) => `[#${n}](${issueUrl(data, {}, n, repo)})`).join(' '), width, 2),
        )
      if (t.where) push('  ' + wrap(t.where, width, 2))
      if (t.need) push('  ' + c(isSel ? '1;33;7' : '1;33', 'YOU:') + ' ' + wrap(t.need, width, 7))
      if (t.need && t.rec) push('  ' + c('1;32', 'Recommend:') + ' ' + wrap(t.rec, width, 13))
      for (const s of t.steps ?? []) push('    ' + c('33', '•') + ' ' + wrap(s, width, 6))
      const s = t.n && sent[t.n]
      if (t.replied && !s) push('  ' + c('1;35', '↩') + ' ' + wrap(t.replied, width, 4))
      if (s) {
        const shown = s.text.length > width - 16 ? s.text.slice(0, width - 17) + '…' : s.text
        if (s.state === 'failed')
          push(
            '  ' +
              c('1;31', `not sent to GitHub: ${s.error ?? 'gh failed'}`) +
              c('2', ` (${shown})`),
          )
        else push('  ' + c('1;32', s.state === 'sending' ? 'sending…' : 'sent ✓') + ' ' + shown)
      }
      if (mouse && t.n && t.need) {
        const line = body.length
        hits.push(
          { line, from: 2, to: 7, action: 'yes', n: t.n },
          { line, from: 9, to: 16, action: 'reply', n: t.n },
        )
        push('  ' + c('1;30;42', '[yes]') + '  ' + c('1;30;46', '[reply]'))
      }
      push('')
    }
  }
  return { header, body, anchors, hits, needs: needCards(data) }
}

export function footerText({ reply, mouse, signed, more = '', refresh = '' }) {
  if (reply)
    return (
      c('1', `reply #${reply.n}: `) +
      reply.text +
      c('7', ' ') +
      c('2', '  Enter sends · Esc cancels')
    )
  const keys = `Tab/n p select · y yes · r reply · m mouse ${mouse ? 'ON (m: off)' : 'off'} · ↑↓ PgUp PgDn g G scroll · q quits`
  return (
    (refresh ? c('1;31', `${refresh} · `) : '') +
    c('2', keys + (signed ? '' : ' · replies UNSIGNED (run board reply-setup)') + more)
  )
}

function main(args) {
  const printMode = args.includes('--print')
  const everyAt = args.indexOf('--every')
  const every = everyAt >= 0 ? Number(args[everyAt + 1]) : 60
  const file = path.resolve(
    args.find((a, i) => !a.startsWith('--') && (everyAt < 0 || i !== everyAt + 1)) ?? 'status.json',
  )
  let repoName
  const load = () => JSON.parse(fs.readFileSync(file, 'utf8'))
  const repo = () =>
    (repoName ??=
      (() => {
        try {
          return load().repo
        } catch {
          return null
        }
      })() ?? configRepo())

  if (printMode) {
    process.stdout.write(printBoard(load(), repo))
    process.exit(0)
  }

  const out = process.stdout
  const key = loadPrivateKey()
  // The refresher keeps the card list current from GitHub; the model only writes notes (`board need`).
  let refreshError = ''
  let refresher = null
  if (!args.includes('--no-refresh')) {
    refresher = spawn(
      process.execPath,
      [
        path.join(path.dirname(fileURLToPath(import.meta.url)), 'refresh.mjs'),
        file,
        '--every',
        String(every > 0 ? every : 60),
      ],
      { stdio: ['ignore', 'ignore', 'pipe'], cwd: path.dirname(file) },
    )
    let buf = ''
    refresher.stderr.setEncoding('utf8')
    refresher.stderr.on('data', (d) => {
      buf += d
      const lines = buf.split('\n')
      buf = lines.pop()
      const last = lines.filter(Boolean).pop()
      if (last === undefined) return
      const next = last === 'ok' ? '' : last.slice(0, 120)
      if (next !== refreshError) {
        refreshError = next
        draw()
      }
    })
    refresher.on('exit', (code) => {
      if (code) {
        refreshError = `refresher stopped (exit ${code})`
        draw()
      }
    })
  }
  let ui = { selected: null, reply: null, mouse: false }
  /** n → { text, state: 'sending' | 'sent' | 'failed', error, card: JSON of the card entry when sent } */
  const sent = {}
  let top = 0
  let data = {}
  let page = { header: '', body: [], anchors: {}, hits: [], needs: [] }
  const rows = () => Math.max(3, out.rows || 24)
  const viewH = () => rows() - 2

  const cardJson = (n) => {
    for (const g of data.groups ?? [])
      for (const t of g.cards ?? []) if (t?.n === n) return JSON.stringify(t)
    return null
  }

  function draw() {
    const maxTop = Math.max(0, page.body.length - viewH())
    top = Math.min(Math.max(0, top), maxTop)
    const slice = page.body.slice(top, top + viewH())
    while (slice.length < viewH()) slice.push('')
    const end = Math.min(page.body.length, top + viewH())
    const more =
      maxTop === 0
        ? ''
        : `  lines ${top + 1}–${end} of ${page.body.length}` + (top < maxTop ? '  ↓ more' : '')
    const footer = footerText({
      reply: ui.reply,
      mouse: ui.mouse,
      signed: Boolean(key),
      more,
      refresh: refreshError,
    })
    // Overwrite each row in place (clear to end of line) rather than clearing the screen, so updates don't flicker.
    const lines = [page.header, ...slice, footer].map((l) => l + `${ESC}[0m${ESC}[K`)
    out.write(`${ESC}[H` + lines.join('\r\n'))
  }

  function refresh() {
    try {
      data = load()
    } catch (e) {
      page = {
        header: c('31', `can't read ${file}: ${e.message}`),
        body: [],
        anchors: {},
        hits: [],
        needs: [],
      }
      return draw()
    }
    // "sent ✓" stays until the agent changes that card's entry (or removes it).
    for (const n of Object.keys(sent))
      if (sent[n].state !== 'sending' && cardJson(Number(n)) !== sent[n].card) delete sent[n]
    const needs = needCards(data)
    if (!needs.includes(ui.selected)) ui.selected = needs[0] ?? null
    if (ui.reply && !needs.includes(ui.reply.n)) ui.reply = null
    page = buildPage(data, {
      width: Math.max(40, (out.columns || 80) - 2),
      selected: ui.selected,
      mouse: ui.mouse,
      sent,
      repo,
    })
    draw()
  }

  function reveal(n) {
    const at = page.anchors[n]
    if (at === undefined) return
    if (at < top || at > top + viewH() - 4) top = Math.max(0, at - 1)
  }

  function send({ n, text }) {
    sent[n] = { text, state: 'sending', card: cardJson(n) }
    const line = key ? signReply(key, { n, text }) : unsignedReply({ n, text })
    try {
      const rf = repliesPath(file)
      fs.mkdirSync(path.dirname(rf), { recursive: true })
      fs.appendFileSync(rf, line + '\n')
    } catch (e) {
      sent[n].error = `reply file: ${e.message}`
    }
    let r = null
    try {
      r = repo()
    } catch {}
    const p = spawn(
      'gh',
      ['issue', 'comment', String(n), ...(r ? ['--repo', r] : []), '--body', text],
      { stdio: ['ignore', 'ignore', 'pipe'] },
    )
    let err = ''
    p.stderr.on('data', (d) => (err += d))
    const done = (ok, why) => {
      if (!sent[n] || sent[n].state !== 'sending') return
      sent[n] = { ...sent[n], state: ok ? 'sent' : 'failed', error: ok ? undefined : why }
      refresh()
    }
    p.on('error', (e) => done(false, e.message))
    p.on('close', (code) => done(code === 0, err.trim().split('\n').pop() || `gh exited ${code}`))
  }

  function openUrl(url) {
    const u = safeUrl(url)
    if (!u) return
    const p = spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [u], {
      stdio: 'ignore',
      detached: true,
    })
    p.on('error', () => {})
    p.unref()
  }

  const mouseOn = `${ESC}[?1000h${ESC}[?1006h`
  const mouseOff = `${ESC}[?1006l${ESC}[?1000l`
  const restore = () => {
    refresher?.kill()
    out.write(`${mouseOff}${ESC}[?7h${ESC}[?1007l${ESC}[?25h${ESC}[?1049l`)
  }
  function quit() {
    restore()
    process.exit(0)
  }

  // Alternate screen, cursor hidden, auto-wrap off, alternate-scroll on: the wheel arrives as ↑/↓ while mouse
  // reporting stays off, so links stay clickable. Mouse mode (m) turns SGR reporting on; the pane then opens links.
  out.write(`${ESC}[?1049h${ESC}[?25l${ESC}[?7l${ESC}[?1007h${ESC}[2J`)
  process.on('SIGINT', quit)
  process.on('SIGTERM', quit)
  process.on('exit', restore)

  if (process.stdin.isTTY) {
    process.stdin.setRawMode(true)
    process.stdin.setEncoding('utf8')
    process.stdin.on('data', (chunk) => {
      const r = handleInput(ui, chunk, { needs: page.needs, viewH: viewH() })
      const selBefore = ui.selected
      ui = r.ui
      let rebuild = ui.selected !== selBefore
      for (const a of r.actions) {
        if (a.quit) return quit()
        if (a.scroll) top += a.scroll
        if (a.top) top = 0
        if (a.bottom) top = Infinity
        if (a.reveal !== undefined) reveal(a.reveal)
        if (a.mouse !== undefined) {
          out.write(a.mouse ? mouseOn : mouseOff)
          rebuild = true
        }
        if (a.send) {
          send(a.send)
          rebuild = true
        }
        if (a.click) {
          const h = hitTest(page.hits, a.click, { top, viewH: viewH() })
          if (h?.action === 'open') openUrl(h.url)
          else if (h?.action === 'yes') {
            ui.selected = h.n
            send({ n: h.n, text: 'yes' })
            rebuild = true
          } else if (h?.action === 'reply') {
            ui = { ...ui, selected: h.n, reply: { n: h.n, text: '' } }
            rebuild = true
          }
        }
      }
      if (rebuild) refresh()
      else draw()
    })
  }

  refresh()
  let timer
  fs.watchFile(file, { interval: 500 }, () => {
    clearTimeout(timer)
    timer = setTimeout(refresh, 100)
  })
  out.on('resize', () => {
    out.write(`${ESC}[2J`)
    refresh()
  })
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))
  main(process.argv.slice(2))
