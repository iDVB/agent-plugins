import assert from 'node:assert/strict'
import { test } from 'node:test'

import { buildGroups } from '../skills/board/refresh.mjs'
import { buildPage, cardLines, printBoard, wrapPlain } from '../skills/board/status-pane.mjs'

const strip = (s) => s.replace(/\x1b\]8;;[^\x1b]*\x1b\\/g, '').replace(/\x1b\[[0-9;]*m/g, '')
const LONG =
  'Memory skill is not loaded by agents: the context call never happens and injection attempts are never reported'

const data = (cards, extra = {}) => ({
  title: 'feat-x test tickets',
  updated: '2030-01-01 09:00 UTC',
  issueBase: 'https://example.test/o/r/issues',
  groups: [
    { title: 'NEED YOUR VERDICT', color: '1;33', cards: cards.filter((c) => c.need) },
    { title: 'OPEN TICKETS', color: '1;34', byStatus: true, cards: cards.filter((c) => !c.need) },
  ],
  ...extra,
})

test('wrapPlain: breaks at spaces, cuts a word longer than the line', () => {
  assert.deepEqual(wrapPlain('aa bb cc', 5), ['aa bb', 'cc'])
  assert.deepEqual(wrapPlain('abcdefghij k', 4), ['abcd', 'efgh', 'ij k'])
  assert.deepEqual(wrapPlain('', 4), [''])
})

test('cardLines: title wraps under itself; status follows when it fits, else gets its own line', () => {
  const lines = cardLines({ num: '#92', title: LONG, board: 'In Progress · api', width: 40 })
    .map(strip)
    .map((l, i) => (i ? l : '#92 ' + l))
  for (const l of lines) assert.ok(l.length <= 40, `${l.length}: ${l}`)
  for (const l of lines.slice(1)) assert.match(l, /^ {4}\S/)
  assert.match(lines.join(' '), /In Progress · api/)
  const short = cardLines({ num: '#1', title: 'Short', board: 'Todo', width: 40 }).map(strip)
  assert.deepEqual(short, ['Short  Todo'])
})

test('buildPage: no visible line wider than the pane; anchors and #n hits on the card’s first line', () => {
  const cards = [
    { n: 92, title: LONG, status: 'In Progress', board: 'In Progress · web-api · @someone' },
    { n: 97, title: 'Import a vault', status: 'Todo', board: 'Todo · web-api' },
    { n: 120, title: LONG, need: 'Pass or fail the search on dev?', rec: 'pass' },
  ]
  for (const width of [40, 58, 120]) {
    const page = buildPage(data(cards), { width, selected: 120 })
    const shown = [page.header, ...page.body].map(strip)
    for (const l of shown) assert.ok(l.length <= width, `width ${width}: ${l.length}: ${l}`)
    for (const n of [92, 97, 120]) {
      assert.ok(strip(page.body[page.anchors[n]]).startsWith(`#${n} `))
      const hit = page.hits.find((h) => h.n === n && h.action === 'open')
      assert.equal(hit.line, page.anchors[n])
      assert.deepEqual([hit.from, hit.to], [0, `#${n}`.length])
    }
    assert.match(shown.join('\n'), /web-api · @someone/)
  }
})

test('buildPage: a selected card keeps its highlight on every title line', () => {
  const card = { n: 120, title: LONG, need: 'Yes?' }
  const page = buildPage(data([card]), { width: 40, selected: 120 })
  const at = page.anchors[120]
  const youAt = page.body.slice(at).findIndex((l) => strip(l).includes('YOU:'))
  const before = page.body.slice(at, at + youAt)
  assert.ok(before.length >= 3)
  for (const l of before) assert.match(l, /\x1b\[1;7m/)
})

test('buildPage: open tickets get one sub-header per status, with a count; the status is not repeated', () => {
  const cards = [
    { n: 1, title: 'a', status: 'In Progress', board: 'In Progress · api' },
    { n: 2, title: 'b', status: 'In Progress', board: 'In Progress · api' },
    { n: 3, title: 'c', status: 'Todo', board: 'Todo · api' },
    { n: 4, title: 'off board' },
  ]
  const text = buildPage(data(cards), { width: 58 }).body.map(strip).join('\n')
  assert.match(text, /^In Progress \(2\)$/m)
  assert.match(text, /^Todo \(1\)$/m)
  assert.match(text, /^Not on the board \(1\)$/m)
  assert.match(text, /^#1 a {2}api$/m)
  assert.equal(text.match(/In Progress/g).length, 1)
  assert.match(
    printBoard(data(cards), () => 'o/r'),
    /_In Progress_\n- \[#1\]/,
  )
})

test('buildGroups: cards carry their status; same-rank statuses stay contiguous; output is deterministic', () => {
  const item = (number, statusName) => ({
    number,
    repo: 'o/r',
    kind: 'Issue',
    open: true,
    title: `t${number}`,
    author: 'w',
    labels: ['fleet'],
    statusName,
  })
  const items = [item(1, 'Blocked'), item(2, 'Backlog'), item(3, 'Blocked'), item(4, 'Todo')]
  const opts = {
    repo: 'o/r',
    labels: ['fleet'],
    roles: { w: 'write' },
    statusKey: (n) => (n === 'Todo' ? 'todo' : null),
  }
  const groups = buildGroups(items, opts)
  assert.equal(groups[1].byStatus, true)
  assert.deepEqual(
    groups[1].cards.map((c) => [c.n, c.status]),
    [
      [4, 'Todo'],
      [2, 'Backlog'],
      [1, 'Blocked'],
      [3, 'Blocked'],
    ],
  )
  assert.equal(JSON.stringify(buildGroups([...items].reverse(), opts)), JSON.stringify(groups))
})
