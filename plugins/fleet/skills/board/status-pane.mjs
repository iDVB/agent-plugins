#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'

import { configRepo } from './repo.mjs'

// The /board watch pane: renders a JSON state file (see SKILL.md → State file).
//   node status-pane.mjs <state.json>           full-screen pane that redraws when the file changes
//   node status-pane.mjs --print <state.json>   the same board once, as Markdown, for chat outside Herdr
// Pane keys: mouse wheel, ↑/↓ or j/k, PgUp/PgDn or space/b, g/Home, G/End; q or Ctrl+C quits.

const args = process.argv.slice(2)
const printMode = args.includes('--print')
const file = path.resolve(args.find((a) => !a.startsWith('--')) ?? 'status.json')
let repo
const defaultIssues = () => `https://github.com/${(repo ??= configRepo())}/issues`

function load() {
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

const issueUrl = (data, card, n = card.n) => card.url ?? `${(data.issueBase ?? defaultIssues()).replace(/\/$/, '')}/${n}`

if (printMode) {
  const data = load()
  const out = [`**${data.title ?? 'Test cards'}** · updated ${data.updated ?? ''}`, '']
  for (const group of data.groups ?? []) {
    out.push(`**${group.title}**`)
    if (!(group.cards ?? []).length) out.push(`_${group.empty ?? 'Nothing here.'}_`)
    for (const t of group.cards ?? []) {
      out.push(`- ${t.n ? `[#${t.n}](${issueUrl(data, t)}) ` : ''}${t.title ?? ''}${t.board ? ` · ${t.board}` : ''}`)
      if (t.cards?.length) out.push(`  ${t.cards.map((n) => `[#${n}](${issueUrl(data, {}, n)})`).join(' ')}`)
      if (t.where) out.push(`  ${t.where}`)
      if (t.need) out.push(`  **YOU:** ${t.need}`)
      for (const s of t.steps ?? []) out.push(`  - ${s}`)
    }
    out.push('')
  }
  process.stdout.write(out.join('\n'))
  process.exit(0)
}

const ESC = '\x1b'
const out = process.stdout
const link = (url, text) => `${ESC}]8;;${url}${ESC}\\${text}${ESC}]8;;${ESC}\\`
const c = (code, s) => `${ESC}[${code}m${s}${ESC}[0m`

const MD = /\[([^\]]*)\]\(([^)]*)\)/g
const visible = (s) => s.replace(MD, '$1').replace(/`/g, '')
const styled = (s) => s.replace(MD, (_, t, u) => c('4;36', link(u, t))).replace(/`([^`]*)`/g, (_, t) => c('35', t))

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

/** The whole page as physical lines (auto-wrap is off, so a line wider than the pane is clipped). */
function build(width) {
  let data
  try {
    data = load()
  } catch (e) {
    return { header: c('31', `can't read ${file}: ${e.message}`), body: [] }
  }
  const header = c('1', data.title ?? 'Test cards') + c('2', `  updated ${data.updated ?? ''}`)
  const body = ['']
  for (const group of data.groups ?? []) {
    const color = group.color ?? '1;37'
    const label = ` ${group.title} `
    body.push(c(`${color};7`, label + ' '.repeat(Math.max(0, width - label.length))))
    body.push('')
    if (!(group.cards ?? []).length) body.push(c('2', `  ${group.empty ?? 'Nothing here.'}`), '')
    for (const t of group.cards ?? []) {
      const board = t.board ? c('2', `  ${t.board}`) : ''
      if (t.n) body.push(c('1;36', link(issueUrl(data, t), `#${t.n}`)) + ' ' + c('1', t.title ?? '') + board)
      else body.push(c('1', t.title ?? '') + board)
      if (t.cards?.length) body.push('  ' + wrap(t.cards.map((n) => `[#${n}](${issueUrl(data, {}, n)})`).join(' '), width, 2))
      if (t.where) body.push('  ' + wrap(t.where, width, 2))
      if (t.need) body.push('  ' + c('1;33', 'YOU: ') + wrap(t.need, width, 7))
      for (const s of t.steps ?? []) body.push('    ' + c('33', '•') + ' ' + wrap(s, width, 6))
      body.push('')
    }
  }
  return { header, body: body.join('\n').split('\n') }
}

let top = 0
let page = { header: '', body: [] }
const rows = () => Math.max(3, out.rows || 24)
const viewH = () => rows() - 2

function draw() {
  const maxTop = Math.max(0, page.body.length - viewH())
  top = Math.min(Math.max(0, top), maxTop)
  const slice = page.body.slice(top, top + viewH())
  while (slice.length < viewH()) slice.push('')
  const end = Math.min(page.body.length, top + viewH())
  const more = maxTop === 0 ? '' : `  lines ${top + 1}–${end} of ${page.body.length}` + (top < maxTop ? '  ↓ more' : '')
  const footer = c('2', `wheel / ↑↓ / PgUp PgDn / g G to scroll · q quits${more}`)
  // Overwrite each row in place (clear to end of line) rather than clearing the screen, so updates don't flicker.
  const lines = [page.header, ...slice, footer].map((l) => l + `${ESC}[0m${ESC}[K`)
  out.write(`${ESC}[H` + lines.join('\r\n'))
}

function refresh() {
  page = build(Math.max(40, (out.columns || 80) - 2))
  draw()
}

function scroll(by) {
  top += by
  draw()
}

const restore = () => out.write(`${ESC}[?7h${ESC}[?1007l${ESC}[?25h${ESC}[?1049l`)
function quit() {
  restore()
  process.exit(0)
}

// Alternate screen, cursor hidden, auto-wrap off, alternate-scroll on: the wheel arrives as ↑/↓ while mouse
// reporting stays off, so links stay clickable.
out.write(`${ESC}[?1049h${ESC}[?25l${ESC}[?7l${ESC}[?1007h${ESC}[2J`)
process.on('SIGINT', quit)
process.on('SIGTERM', quit)
process.on('exit', restore)

if (process.stdin.isTTY) {
  process.stdin.setRawMode(true)
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', (k) => {
    // One wheel notch can arrive as several ↑/↓ in one chunk.
    const ups = (k.match(/\x1b\[A|\x1bOA/g) ?? []).length + (k.match(/k/g) ?? []).length
    const downs = (k.match(/\x1b\[B|\x1bOB/g) ?? []).length + (k.match(/j/g) ?? []).length
    if (k === 'q' || k === '\x03') return quit()
    if (k === '\x1b[5~' || k === 'b') return scroll(-viewH() + 1)
    if (k === '\x1b[6~' || k === ' ') return scroll(viewH() - 1)
    if (k === 'g' || k === '\x1b[H' || k === '\x1b[1~' || k === '\x1bOH') {
      top = 0
      return draw()
    }
    if (k === 'G' || k === '\x1b[F' || k === '\x1b[4~' || k === '\x1bOF') {
      top = Infinity
      return draw()
    }
    if (ups || downs) scroll(downs - ups)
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
