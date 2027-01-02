#!/usr/bin/env node
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { isMain } from '../../scripts/lib/is-main.mjs'

import { editBox, handleInput, hitTest, imagePaths, safeUrl } from './lib/pane-keys.mjs'
import { clear as clearQuestions, migrate as migrateQuestions, signAnswer } from './lib/questions.mjs'
import { loadPrivateKey, repliesPath, signReply, unsignedReply } from './lib/replies.mjs'
import { enqueue } from '../../scripts/lib/fleet-inbox.mjs'

import { configRepo } from './repo.mjs'

// The /board watch pane: renders a JSON state file (see references/watch.md → State file schema) and answers cards.
//   node status-pane.mjs <state.json> [--every 60] [--no-refresh]   full-screen pane; redraws when the file changes
//   node status-pane.mjs --print <state.json>   the same board once, as Markdown, for chat outside Herdr
// The full-screen pane starts refresh.mjs as a child (every 60 s, `--every <s>`; `--no-refresh` skips it), so the
// card list stays current from GitHub with no model in the loop.
// Keys: wheel, ↑/↓ or j/k, PgUp/PgDn or space/b, g/Home, G/End scroll; Tab/Shift-Tab or n/p select a card that
// waits on you; y = yes; r = reply box (Enter sends, Esc cancels; on a question, #687, both only draft, and S sends
// every draft at once); m = mouse mode ([yes]/[reply] buttons, #n links
// open from the pane); q or Ctrl+C quits. An answer is posted as your GitHub comment and appended, signed, to
// `<state>.replies.jsonl` for the watch.

const FLEET_MSG = fileURLToPath(new URL('../../scripts/fleet-msg.mjs', import.meta.url))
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
/** A link's short label (#787): host and path, trimmed to fit; the whole URL stays in the hyperlink. */
export function linkLabel(url, max = 60) {
  let s = String(url)
  try {
    const u = new URL(s)
    s = `${u.host}${u.pathname === '/' ? '' : u.pathname}${u.search}${u.hash}`
  } catch {}
  return s.length > max ? `${s.slice(0, max - 1)}…` : s
}

export const boardRest = (t, sub) =>
  sub && t.status && t.board?.startsWith(t.status)
    ? t.board.slice(t.status.length).replace(/^ · /, '')
    : (t.board ?? '')

export function printBoard(data, repo) {
  const out = [`**${data.title ?? 'Test cards'}** · updated ${data.updated ?? ''}`, '']
  for (const group of data.groups ?? []) {
    if (!group.bare) out.push(`**${group.title}**`)
    if (!(group.cards ?? []).length) out.push(`_${group.empty ?? 'Nothing here.'}_`)
    let status
    for (const t of group.cards ?? []) {
      if (group.byStatus && (t.status ?? '') !== status) {
        status = t.status ?? ''
        out.push(`_${status || 'Not on the board'}_`)
      }
      out.push(
        `- ${typeof t.n === 'string' ? `${t.n} ` : t.n ? `[#${t.n}](${issueUrl(data, t, t.n, repo)}) ` : ''}${t.title ?? ''}${t.board ? ` · ${t.board}` : ''}`,
      )
      if (t.cards?.length)
        out.push(`  ${t.cards.map((n) => `[#${n}](${issueUrl(data, {}, n, repo)})`).join(' ')}`)
      ;(t.links ?? []).forEach((u, i) => out.push(`  ↗${i + 1} [${linkLabel(u)}](${u})`))
      if (t.where) out.push(`  ${t.where}`)
      if (t.need && typeof t.n !== 'string') out.push(`  **YOU:** ${t.need}`)
      if (t.need && t.rec) out.push(`  Recommend: ${t.rec}`)
      if (t.replied) out.push(`  ↩ ${t.replied}`)
      for (const s of t.steps ?? []) out.push(`  - ${s}`)
    }
    out.push('')
  }
  return out.join('\n')
}

/**
 * The questions file as the pane's first group (#687): each question selectable like a card that waits on the
 * person (`y` agrees to its recommendation, `r` answers), keyed by its id (`q3`) instead of an issue number.
 */
export function questionsGroup(q) {
  return {
    title: 'Questions',
    color: '1;33',
    empty: 'No questions waiting on you.',
    cards: (q?.questions ?? []).map((x) => ({
      n: x.id,
      // the question is the title (selected, it highlights); `need` only marks it as waiting on the person
      title: x.text,
      need: x.text,
      ...(x.rec ? { rec: x.rec } : {}),
      ...(x.card ? { cards: [x.card] } : {}),
      ...(x.links?.length ? { links: x.links } : {}),
    })),
  }
}

/** The board state, unless it is missing or turned off (`board pane off`): then no card groups. */
export function boardShown(data) {
  return data && !data.off ? data : { title: data?.title }
}

/** The page data: the questions first (when there is a questions file), then the board's groups. */
export function withQuestions(board, q) {
  const b = boardShown(board)
  if (!q) return b
  // questions only: the page header already says Questions, so their group has no bar of its own
  const alone = !(b.groups ?? []).length
  return { ...b, title: b.title ?? 'Questions', groups: [{ ...questionsGroup(q), bare: alone }, ...(b.groups ?? [])] }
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
  { width, selected = null, mouse = false, sent = {}, repo = () => 'owner/repo', drafts = {}, typing = null },
) {
  const name = String(data.title ?? 'Test cards').slice(0, width)
  const when = (data.updated ? `  updated ${data.updated}` : '').slice(0, Math.max(0, width - name.length))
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
    if (!group.bare) push(c(`${color};7`, label + ' '.repeat(Math.max(0, width - label.length))), '')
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
      if (typeof t.n === 'number') {
        const url = issueUrl(data, t, t.n, repo)
        anchors[t.n] = body.length
        hits.push({ line: body.length, from: 0, to: num.length, action: 'open', n: t.n, url })
        lines[0] = c('1;36', link(url, num)) + ' ' + lines[0]
      } else if (t.n) lines[0] = c('1;33', String(t.n)) + ' ' + lines[0]
      push(...lines)
      if (t.cards?.length)
        push(
          '  ' +
            wrap(t.cards.map((n) => `[#${n}](${issueUrl(data, {}, n, repo)})`).join(' '), width, 2),
        )
      // #787: each link on its own line, a short label that opens the whole URL (OSC 8; a click in mouse mode)
      ;(t.links ?? []).forEach((u, i) => {
        const url = safeUrl(u)
        if (!url) return
        const tag = `↗${i + 1} `
        const label = linkLabel(url, Math.max(10, width - tag.length - 2))
        hits.push({ line: body.length, from: 2, to: 2 + tag.length + label.length, action: 'open', url })
        push('  ' + c('1;36', tag) + c('4;36', link(url, label)))
      })
      if (t.where) push('  ' + wrap(t.where, width, 2))
      if (t.need && typeof t.n !== 'string')
        push('  ' + c(isSel ? '1;33;7' : '1;33', 'YOU:') + ' ' + wrap(t.need, width, 7))
      if (t.need && t.rec) push('  ' + c('1;32', 'Recommend:') + ' ' + wrap(t.rec, width, 13))
      // #687: a question's answer is drafted in place, under it, and sent with the others on S
      if (typeof t.n === 'string') {
        const shown =
          typing?.n === t.n
            ? (() => {
                const cs = [...typing.text]
                const at = Math.min(typing.cursor ?? cs.length, cs.length)
                return [...cs.slice(0, at), '▌', ...cs.slice(at)].join('')
              })()
            : drafts[t.n]
        if (shown) {
          // each line of a multi-line answer wraps on its own, under the first
          const ls = shown.split('\n')
          ls.forEach((l, i) =>
            push((i ? '    ' : '  ' + c('1;36', '✎') + ' ') + wrap(l || ' ', width, 4) + (i === ls.length - 1 && typing?.n !== t.n ? c('2', '  (draft)') : '')),
          )
        }
      }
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

export function footerText({ reply, mouse, signed, more = '', refresh = '', drafted = 0 }) {
  if (reply && typeof reply.n === 'string')
    return c('1', `answer ${reply.n} `) + c('2', ' Shift+Enter new line · ⌘←/→ line ends · ⌘⌫ to line start · Ctrl+V image · Enter keeps it · Esc cancels')
  if (reply)
    return (
      c('1', `reply ${typeof reply.n === 'number' ? '#' : ''}${reply.n}: `) +
      reply.text +
      c('7', ' ') +
      c('2', '  Enter sends · Esc cancels')
    )
  const keys = `${drafted ? `Enter or s sends ${drafted} answer${drafted > 1 ? 's' : ''} · ` : ''}Tab/n p select · y yes · r reply · m mouse ${mouse ? 'ON (m: off)' : 'off'} · ↑↓ PgUp PgDn g G scroll · q quits`
  return (
    (refresh ? c('1;31', `${refresh} · `) : '') +
    c('2', keys + (signed ? '' : ' · replies UNSIGNED (run board reply-setup)') + more)
  )
}

function main(args) {
  const printMode = args.includes('--print')
  const valueOf = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined)
  const every = Number(valueOf('--every') ?? 60)
  const valueAt = new Set(['--every', '--questions', '--title'].map((f) => args.indexOf(f) + 1).filter((i) => i > 0))
  const file = path.resolve(args.find((a, i) => !a.startsWith('--') && !valueAt.has(i)) ?? 'status.json')
  const qFile = valueOf('--questions') ? path.resolve(valueOf('--questions')) : null
  const paneTitle = valueOf('--title')
  let repoName
  // #687: with --questions the board file may not exist yet (no /board watch): questions only until it does
  const loadBoard = () => {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'))
    } catch (e) {
      if (qFile && e.code === 'ENOENT') return null
      throw e
    }
  }
  if (qFile) migrateQuestions(qFile)
  const loadQuestions = () => {
    if (!qFile) return null
    try {
      return JSON.parse(fs.readFileSync(qFile, 'utf8'))
    } catch {
      return { questions: [] }
    }
  }
  const load = () => withQuestions(loadBoard(), loadQuestions())
  const boardOn = () => {
    if (!qFile) return true // a board-only pane refreshes as before
    const b = loadBoard()
    return Boolean(b && !b.off)
  }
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
  if (paneTitle) out.write(`${ESC}]0;${paneTitle.replace(/[\x00-\x1f]/g, '')}\x07`)
  // The refresher keeps the card list current from GitHub; the model only writes notes (`board need`). With
  // --questions it runs only while the board is on (its state file exists and isn't `off`).
  let refreshError = ''
  let refresher = null
  const syncRefresher = () => {
    if (args.includes('--no-refresh')) return
    const on = boardOn()
    if (on && !refresher) startRefresher()
    else if (!on && refresher) {
      refresher.kill()
      refresher = null
      refreshError = ''
    }
  }
  function startRefresher() {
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
    const self = refresher
    refresher.on('exit', (code) => {
      if (refresher === self) refresher = null
      if (code) {
        refreshError = `refresher stopped (exit ${code})`
        draw()
      }
    })
  }
  let ui = { selected: null, reply: null, mouse: false }
  /** n → { text, state: 'sending' | 'sent' | 'failed', error, card: JSON of the card entry when sent } */
  const sent = {}
  /** question id → drafted answer (#687), sent together on S */
  const drafts = {}
  /** question id → image files its draft names as [Image #1], [Image #2]… (#687), copied beside the questions file */
  const images = {}
  const imageDir = () => path.join(path.dirname(qFile), 'images')
  // drafts outlive the pane (#687): kept beside the questions file, the pane's own; no agent reads it
  const draftsFile = qFile ? qFile.replace(/\.json$/, '.drafts.json') : null
  try {
    const saved = draftsFile ? JSON.parse(fs.readFileSync(draftsFile, 'utf8')) : {}
    Object.assign(drafts, saved.drafts ?? {})
    Object.assign(images, saved.images ?? {})
  } catch {}
  let savedJson = ''
  const saveDrafts = () => {
    if (!draftsFile) return
    const next = JSON.stringify({ drafts, images })
    if (next === savedJson) return
    savedJson = next
    try {
      fs.writeFileSync(draftsFile, next + '\n', { mode: 0o600 })
    } catch {}
  }
  /** Register a copied image for question n and type its placeholder at the cursor, as the prompt does. */
  const placeImage = (n, file) => {
    const list = (images[n] ??= [])
    list.push(file)
    const tag = `[Image #${list.length}]`
    if (ui.reply?.n === n) ui.reply = editBox(ui.reply, { paste: tag })
    else drafts[n] = `${drafts[n] ? `${drafts[n]} ` : ''}${tag}`
  }
  /** Pasted image files (#687): each copied in and shown as [Image #N]; a path that isn't a file stays as text. */
  function attach({ n, paths }) {
    for (const src of paths) {
      const from = src.startsWith('~/') ? path.join(process.env.HOME ?? '', src.slice(2)) : src
      try {
        if (!fs.statSync(from).isFile()) throw new Error('not a file')
        fs.mkdirSync(imageDir(), { recursive: true })
        const to = path.join(imageDir(), `${n}-${Date.now()}-${(images[n]?.length ?? 0) + 1}${path.extname(from).toLowerCase()}`)
        fs.copyFileSync(from, to)
        placeImage(n, to)
      } catch {
        if (ui.reply?.n === n) ui.reply = editBox(ui.reply, { paste: src })
      }
    }
  }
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
      drafted: Object.keys(drafts).length,
    })
    // Overwrite each row in place (clear to end of line) rather than clearing the screen, so updates don't flicker.
    const lines = [page.header, ...slice, footer].map((l) => l + `${ESC}[0m${ESC}[K`)
    out.write(`${ESC}[H` + lines.join('\r\n'))
  }

  function refresh() {
    try {
      syncRefresher()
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
    for (const id of Object.keys(drafts)) if (!needs.includes(id)) delete drafts[id]
    for (const id of Object.keys(images)) if (!needs.includes(id)) delete images[id]
    saveDrafts()
    if (!needs.includes(ui.selected)) ui.selected = needs[0] ?? null
    if (ui.reply && !needs.includes(ui.reply.n)) ui.reply = null
    page = buildPage(data, {
      width: Math.max(40, (out.columns || 80) - 2),
      selected: ui.selected,
      mouse: ui.mouse,
      sent,
      repo,
      drafts,
      typing: ui.reply && typeof ui.reply.n === 'string' ? ui.reply : null,
    })
    draw()
  }

  function reveal(n) {
    const at = page.anchors[n]
    if (at === undefined) return
    if (at < top || at > top + viewH() - 4) top = Math.max(0, at - 1)
  }

  function send({ n, text }) {
    if (typeof n === 'string') return answer({ n, text })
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

  /** #687: `y` or `r` on a question only drafts its answer (`y`: the recommendation); S sends them all. */
  function answer({ n, text }) {
    if (text) drafts[n] = text === 'yes' ? (questionRec(n) ?? 'yes') : text
    else delete drafts[n]
  }

  /**
   * Ctrl+V in a question's answer (#687): the clipboard image (macOS) saved beside the questions file, its path added
   * to the draft as `[image: <path>]`; the coordinator opens it with its Read tool. Runs only on the person's key.
   */
  function pasteImage(n, { text = false } = {}) {
    if (process.platform !== 'darwin' || !qFile) return
    // Cmd+V with no image on the clipboard pastes its text, as the terminal would have
    const pasteText = () => {
      if (!text) return
      const t = spawn('pbpaste', [], { stdio: ['ignore', 'pipe', 'ignore'] })
      let buf = ''
      t.stdout.setEncoding('utf8')
      t.stdout.on('data', (d) => (buf += d))
      t.on('error', () => {})
      t.on('close', () => {
        if (!buf || ui.reply?.n !== n) return
        const paths = imagePaths(buf)
        if (paths.length) attach({ n, paths })
        else ui.reply = editBox(ui.reply, { paste: buf })
        refresh()
      })
    }
    const dir = imageDir()
    const file = path.join(dir, `${n}-${Date.now()}-${(images[n]?.length ?? 0) + 1}.png`)
    try {
      fs.mkdirSync(dir, { recursive: true })
    } catch {
      return
    }
    const as = (x) => x.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
    const p = spawn(
      'osascript',
      [
        '-e', `set f to open for access POSIX file "${as(file)}" with write permission`,
        '-e', 'try',
        '-e', 'write (the clipboard as «class PNGf») to f',
        '-e', 'on error e',
        '-e', 'close access f',
        '-e', 'error e',
        '-e', 'end try',
        '-e', 'close access f',
      ],
      { stdio: 'ignore' },
    )
    p.on('error', () => {})
    p.on('close', (code) => {
      let size = 0
      try {
        size = fs.statSync(file).size
      } catch {}
      if (code !== 0 || !size) {
        fs.rmSync(file, { force: true })
        return pasteText()
      }
      placeImage(n, file)
      refresh()
    })
  }

  const questionRec = (n) => loadQuestions()?.questions?.find((x) => x.id === n)?.rec

  /**
   * Every draft, signed, as one file in the asking session's fleet inbox (one line each), then one nudge: a batch
   * wakes the coordinator once. Never to GitHub.
   */
  function submit() {
    const ids = Object.keys(drafts)
    if (!ids.length) return
    const q = loadQuestions()
    const mark = (state, error) => {
      for (const n of ids) sent[n] = { text: drafts[n], state, error, card: cardJson(n) }
    }
    try {
      if (!q?.session) throw new Error('no session on the questions file')
      // the answer names its images by placeholder; the files follow as `[Image #k]: <path>` lines
      const full = (n) => {
        const used = (images[n] ?? []).map((f, i) => [`[Image #${i + 1}]`, f]).filter(([tag]) => drafts[n].includes(tag))
        return [drafts[n], ...used.map(([tag, f]) => `${tag}: ${f}`)].join('\n')
      }
      const lines = ids.map((n) =>
        key
          ? signAnswer(key, { q: n, text: full(n) })
          : JSON.stringify({ q: n, text: full(n), ts: new Date().toISOString() }),
      )
      const ans = enqueue({ session: q.session, text: lines.join('\n'), ext: '.ans' })
      const p = spawn(process.execPath, [FLEET_MSG, '_nudge', q.session, ans], { stdio: 'ignore', detached: true })
      p.on('error', () => {})
      p.unref()
      for (const n of ids) {
        delete drafts[n]
        delete images[n]
      }
      // answered questions leave the pane at once (#687): the answer waits in the inbox, and the agent spends no call
      // clearing them
      clearQuestions(qFile, ids)
    } catch (e) {
      mark('failed', e.message)
    }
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
    out.write(`${ESC}[<u${ESC}[>4m${ESC}[?2004l${mouseOff}${ESC}[?7h${ESC}[?1007l${ESC}[?25h${ESC}[?1049l`)
  }
  function quit() {
    restore()
    process.exit(0)
  }

  // Alternate screen, cursor hidden, auto-wrap off, alternate-scroll on: the wheel arrives as ↑/↓ while mouse
  // reporting stays off, so links stay clickable. Mouse mode (m) turns SGR reporting on; the pane then opens links.
  // bracketed paste on (#687): a pasted block arrives as one piece, so its newlines don't send the box
  // kitty keyboard protocol, disambiguate (CSI > 1 u: Herdr sends Shift+Enter as CSI 13;2u, as Claude Code gets it),
  // and xterm modifyOtherKeys 1: Shift+Enter arrives as its own key (Ctrl+C and Esc stay as they are)
  out.write(`${ESC}[?1049h${ESC}[?25l${ESC}[?7l${ESC}[?1007h${ESC}[?2004h${ESC}[>4;1m${ESC}[>1u${ESC}[2J`)
  process.on('SIGINT', quit)
  process.on('SIGTERM', quit)
  process.on('exit', restore)

  if (process.stdin.isTTY) {
    process.stdin.setRawMode(true)
    process.stdin.setEncoding('utf8')
    // FLEET_PANE_KEYLOG=<file>: the raw bytes of each key, to see what a terminal sends (#687); off by default
    const keylog = process.env.FLEET_PANE_KEYLOG
    process.stdin.on('data', (chunk) => {
      if (keylog)
        try {
          fs.appendFileSync(keylog, JSON.stringify(chunk) + '\n')
        } catch {}
      const r = handleInput(ui, chunk, { needs: page.needs, viewH: viewH(), drafts })
      const selBefore = ui.selected
      const wasTyping = typeof ui.reply?.n === 'string'
      ui = r.ui
      // typing an answer draws in place under its question (#687), so each key in that box rebuilds the page
      let rebuild = ui.selected !== selBefore || wasTyping || typeof ui.reply?.n === 'string'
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
        if (a.pasteImage) pasteImage(a.pasteImage, { text: a.text })
        if (a.attach) attach(a.attach)
        if (a.submit) {
          submit()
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
  for (const f of [file, qFile].filter(Boolean))
    fs.watchFile(f, { interval: 500 }, () => {
      clearTimeout(timer)
      timer = setTimeout(refresh, 100)
    })
  out.on('resize', () => {
    out.write(`${ESC}[2J`)
    refresh()
  })
}

if (isMain(import.meta.url)) main(process.argv.slice(2))
