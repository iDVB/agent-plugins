import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import { main } from '../skills/board/board.mjs'
import {
  handleInput,
  hitTest,
  moveSelection,
  safeUrl,
  tokenize,
} from '../skills/board/lib/pane-keys.mjs'
import {
  checkReplies,
  generateKeys,
  keyFilePath,
  loadPrivateKey,
  privateKeyFrom,
  publicKeyFrom,
  publicKeyPath,
  repliesPath,
  setupKeys,
  signReply,
  unsignedReply,
  verifyLine,
} from '../skills/board/lib/replies.mjs'
import { buildPage, footerText, needCards } from '../skills/board/status-pane.mjs'
import { checkPaneReplies } from '../skills/board/watch.mjs'

const keys = generateKeys()
const priv = privateKeyFrom(keys.privateB64)
const pub = publicKeyFrom(keys.publicPem)
const other = privateKeyFrom(generateKeys().privateB64)
const NOW = Date.parse('2030-01-01T12:00:00Z')
const ts = new Date(NOW - 5000).toISOString()

// --- signing

test('a signed line verifies; tampered text, another key, replays and stale lines do not', () => {
  const line = signReply(priv, { n: 7, text: 'yes', ts, nonce: 'a1' })
  assert.deepEqual(verifyLine(line, { publicKey: pub, now: NOW }), {
    ok: true,
    n: 7,
    text: 'yes',
    nonce: 'a1',
  })
  const tampered = JSON.stringify({ ...JSON.parse(line), text: 'no' })
  assert.equal(verifyLine(tampered, { publicKey: pub, now: NOW }).why, 'bad signature')
  const renumbered = JSON.stringify({ ...JSON.parse(line), n: 8 })
  assert.equal(verifyLine(renumbered, { publicKey: pub, now: NOW }).why, 'bad signature')
  const forged = signReply(other, { n: 7, text: 'yes', ts, nonce: 'a2' })
  assert.equal(verifyLine(forged, { publicKey: pub, now: NOW }).why, 'bad signature')
  assert.match(
    verifyLine(line, { publicKey: pub, now: NOW, seen: new Set(['a1']) }).why,
    /replayed/,
  )
  const old = signReply(priv, {
    n: 7,
    text: 'yes',
    ts: new Date(NOW - 11 * 60e3).toISOString(),
    nonce: 'a3',
  })
  assert.match(verifyLine(old, { publicKey: pub, now: NOW }).why, /stale \(11 min old\)/)
  const future = signReply(priv, {
    n: 7,
    text: 'yes',
    ts: new Date(NOW + 5 * 60e3).toISOString(),
    nonce: 'a4',
  })
  assert.match(verifyLine(future, { publicKey: pub, now: NOW }).why, /stale/)
})

test('unsigned lines, no public key and junk are untrusted', () => {
  assert.match(
    verifyLine(unsignedReply({ n: 3, text: 'yes', ts }), { publicKey: pub, now: NOW }).why,
    /unsigned/,
  )
  const line = signReply(priv, { n: 3, text: 'yes', ts, nonce: 'b' })
  assert.match(verifyLine(line, { publicKey: null, now: NOW }).why, /no public key/)
  assert.equal(verifyLine('nope', { publicKey: pub }).why, 'not JSON')
  assert.equal(verifyLine('{"n":"x"}', { publicKey: pub }).why, 'malformed')
})

test('checkReplies reads complete new lines from the offset and remembers nonces', () => {
  const l1 = signReply(priv, { n: 1, text: 'yes', ts, nonce: 'n1' })
  const l2 = signReply(priv, { n: 2, text: 'ship it\nnow', ts, nonce: 'n2' })
  const text = `${l1}\n${l2}\n{"partial`
  const r = checkReplies(text, { publicKey: pub, now: NOW, oneLine: (s) => s.replace(/\n/g, ' ') })
  assert.deepEqual(r.lines, ['REPLY #1 by you (pane): yes', 'REPLY #2 by you (pane): ship it now'])
  assert.equal(r.offset, Buffer.byteLength(`${l1}\n${l2}\n`))
  assert.deepEqual(Object.keys(r.seen).sort(), ['n1', 'n2'])
  // nothing new after the offset
  assert.deepEqual(
    checkReplies(text, { offset: r.offset, seen: r.seen, publicKey: pub, now: NOW }).lines,
    [],
  )
  // a copied line appended again is a replay
  const again = checkReplies(`${text.replace('{"partial', '')}${l1}\n`, {
    offset: r.offset,
    seen: r.seen,
    publicKey: pub,
    now: NOW,
  })
  assert.match(again.lines[0], /^UNTRUSTED PANE REPLY #1 — not acted on: replayed/)
  // a file shorter than the offset was replaced: read from the start
  assert.equal(
    checkReplies(`${l1}\n`, { offset: 9999, seen: r.seen, publicKey: pub, now: NOW }).lines.length,
    1,
  )
})

test('checkReplies prunes nonces older than twice the age limit', () => {
  const seen = {
    old: new Date(NOW - 30 * 60e3).toISOString(),
    recent: new Date(NOW - 60e3).toISOString(),
  }
  assert.deepEqual(Object.keys(checkReplies('', { seen, publicKey: pub, now: NOW }).seen), [
    'recent',
  ])
})

test('watch: checkPaneReplies patches the state only when something is new', () => {
  const l = signReply(priv, { n: 4, text: 'yes', ts: new Date().toISOString(), nonce: 'w1' })
  const first = checkPaneReplies({}, `${l}\n`, { publicKey: pub })
  assert.deepEqual(first.lines, ['REPLY #4 by you (pane): yes'])
  assert.equal(first.patch.replyOffset, l.length + 1)
  const second = checkPaneReplies({ ...first.patch }, `${l}\n`, { publicKey: pub })
  assert.deepEqual(second, { lines: [], patch: null })
  const unsigned = checkPaneReplies({}, `${unsignedReply({ n: 4, text: 'yes' })}\n`, {
    publicKey: pub,
  })
  assert.match(unsigned.lines[0], /^UNTRUSTED PANE REPLY #4/)
  assert.doesNotMatch(unsigned.lines[0], /: yes$/)
})

test('repliesPath sits next to the state file', () => {
  assert.equal(repliesPath('/r/.fleet/board/feat-x.json'), '/r/.fleet/board/feat-x.replies.jsonl')
})

// --- key setup and loading (never the real Keychain)

function fakeRun(store, { hasSecretTool = false } = {}) {
  const calls = []
  return {
    calls,
    run(cmd, args, input) {
      calls.push([cmd, ...args])
      if (cmd === 'sh') return { status: hasSecretTool ? 0 : 1, stdout: '' }
      if (cmd === 'security' && args[0] === 'add-generic-password') {
        store.value = args[args.indexOf('-w') + 1]
        return { status: 0, stdout: '' }
      }
      if (cmd === 'security' && args[0] === 'find-generic-password')
        return store.value ? { status: 0, stdout: store.value + '\n' } : { status: 44, stdout: '' }
      if (cmd === 'secret-tool' && args[0] === 'store') {
        store.value = input
        return { status: 0, stdout: '' }
      }
      if (cmd === 'secret-tool' && args[0] === 'lookup')
        return { status: store.value ? 0 : 1, stdout: store.value ?? '' }
      return { status: 1, stdout: '' }
    },
  }
}

const tmpHome = () => fs.mkdtempSync(path.join(os.tmpdir(), 'board-reply-'))

test('setup on macOS stores the key in the Keychain, pins the public key, and refuses to redo without --force', () => {
  const home = tmpHome()
  const store = {}
  const f = fakeRun(store)
  const r = setupKeys({ platform: 'darwin', run: f.run, home, user: 'u' })
  assert.match(r.where, /Keychain/)
  assert.ok(
    f.calls.some((c) => c[0] === 'security' && c.includes('fleet-board-reply') && c.includes('-U')),
  )
  assert.ok(fs.existsSync(publicKeyPath(home)))
  assert.ok(!fs.existsSync(keyFilePath(home)))
  const k = loadPrivateKey({ platform: 'darwin', run: f.run, home, user: 'u' })
  const line = signReply(k, { n: 1, text: 'yes', ts: new Date().toISOString(), nonce: 'k' })
  const p = publicKeyFrom(fs.readFileSync(publicKeyPath(home), 'utf8'))
  assert.equal(verifyLine(line, { publicKey: p }).ok, true)
  assert.throws(() => setupKeys({ platform: 'darwin', run: f.run, home, user: 'u' }), /exists/)
  setupKeys({ platform: 'darwin', run: f.run, home, user: 'u', force: true })
})

test('setup on Linux uses secret-tool when present, else a 0600 file with a note', () => {
  const home1 = tmpHome()
  const s1 = {}
  const f1 = fakeRun(s1, { hasSecretTool: true })
  assert.match(
    setupKeys({ platform: 'linux', run: f1.run, home: home1, user: 'u' }).where,
    /Secret Service/,
  )
  assert.ok(loadPrivateKey({ platform: 'linux', run: f1.run, home: home1, user: 'u' }))

  const home2 = tmpHome()
  const f2 = fakeRun({})
  const r = setupKeys({ platform: 'linux', run: f2.run, home: home2, user: 'u' })
  assert.equal(r.where, keyFilePath(home2))
  assert.match(r.note, /weaker/)
  assert.equal(fs.statSync(keyFilePath(home2)).mode & 0o777, 0o600)
  assert.ok(loadPrivateKey({ platform: 'linux', run: f2.run, home: home2, user: 'u' }))
})

test('no key set up: loadPrivateKey is null', () => {
  assert.equal(
    loadPrivateKey({ platform: 'darwin', run: fakeRun({}).run, home: tmpHome(), user: 'u' }),
    null,
  )
})

test('board reply-setup runs without repo config and prints where the keys went', async () => {
  let out = ''
  const code = await main(['reply-setup', '--force'], {
    out: (s) => (out += s),
    setupKeys: (o) => ({
      where: 'Keychain',
      publicPath: '/h/.config/fleet/board-reply.pub',
      force: o.force,
    }),
  })
  assert.equal(code, 0)
  assert.match(out, /private key: Keychain/)
  assert.match(out, /Restart any open board pane/)
})

// --- pane input

test('tokenize splits keys, text and SGR mouse reports', () => {
  assert.deepEqual(tokenize('\x1b[A\x1b[Bjy'), [
    { key: 'up' },
    { key: 'down' },
    { ch: 'j' },
    { ch: 'y' },
  ])
  assert.deepEqual(tokenize('\x1b[<0;12;5M\x1b[<0;12;5m'), [
    { mouse: { b: 0, x: 12, y: 5, press: true } },
    { mouse: { b: 0, x: 12, y: 5, press: false } },
  ])
  assert.deepEqual(tokenize('\x1b'), [{ key: 'esc' }])
  assert.deepEqual(tokenize('\t\x1b[Z\r\x7f\x03'), [
    { key: 'tab' },
    { key: 'backtab' },
    { key: 'enter' },
    { key: 'backspace' },
    { key: 'ctrl-c' },
  ])
})

const ui0 = { selected: null, reply: null, mouse: false }
const ctx = { needs: [10, 20, 30], viewH: 20 }

test('scrolling keys keep working; a wheel notch of several ↑ scrolls by its count', () => {
  assert.deepEqual(handleInput(ui0, '\x1b[A\x1b[A\x1b[A', ctx).actions, [{ scroll: -3 }])
  assert.deepEqual(handleInput(ui0, 'j', ctx).actions, [{ scroll: 1 }])
  assert.deepEqual(handleInput(ui0, '\x1b[6~', ctx).actions, [{ scroll: 19 }])
  assert.deepEqual(handleInput(ui0, 'G', ctx).actions, [{ bottom: true }])
  assert.deepEqual(handleInput(ui0, 'q', ctx).actions, [{ quit: true }])
})

test('selection starts on the first card that needs you and moves with Tab / n / p / Shift-Tab, wrapping', () => {
  let r = handleInput(ui0, 'x', ctx)
  assert.equal(r.ui.selected, 10)
  r = handleInput(r.ui, '\t', ctx)
  assert.equal(r.ui.selected, 20)
  assert.deepEqual(r.actions, [{ reveal: 20 }])
  r = handleInput(r.ui, 'nn', ctx)
  assert.equal(r.ui.selected, 10)
  r = handleInput(r.ui, 'p', ctx)
  assert.equal(r.ui.selected, 30)
  r = handleInput(r.ui, '\x1b[Z', ctx)
  assert.equal(r.ui.selected, 20)
  assert.equal(handleInput(ui0, '\t', { needs: [] }).ui.selected, null)
  assert.equal(moveSelection([5], 5, 1), 5)
})

test('y sends yes for the selected card; nothing selected, nothing sent', () => {
  assert.deepEqual(handleInput({ ...ui0, selected: 20 }, 'y', ctx).actions, [
    { send: { n: 20, text: 'yes', kind: 'yes' } },
  ])
  assert.deepEqual(handleInput(ui0, 'y', { needs: [] }).actions, [])
})

test('r opens the reply box: typing (q and j are text), Backspace, Enter sends, Esc cancels', () => {
  let r = handleInput({ ...ui0, selected: 30 }, 'r', ctx)
  assert.deepEqual(r.ui.reply, { n: 30, text: '' })
  r = handleInput(r.ui, 'qj ok', ctx)
  assert.equal(r.ui.reply.text, 'qj ok')
  r = handleInput(r.ui, '\x7f\x7fyes', ctx)
  assert.equal(r.ui.reply.text, 'qj yes')
  const sent = handleInput(r.ui, '\r', ctx)
  assert.equal(sent.ui.reply, null)
  assert.deepEqual(sent.actions[0], { send: { n: 30, text: 'qj yes', kind: 'reply' } })
  const cancelled = handleInput(r.ui, '\x1b', ctx)
  assert.equal(cancelled.ui.reply, null)
  assert.ok(!cancelled.actions.some((a) => a.send))
  // an empty reply sends nothing
  assert.ok(
    !handleInput({ ...ui0, reply: { n: 30, text: '  ' } }, '\r', ctx).actions.some((a) => a.send),
  )
})

test('m toggles mouse mode; clicks and wheel arrive as actions', () => {
  const on = handleInput(ui0, 'm', ctx)
  assert.equal(on.ui.mouse, true)
  assert.deepEqual(on.actions, [{ mouse: true }])
  assert.deepEqual(handleInput(on.ui, 'm', ctx).actions, [{ mouse: false }])
  assert.deepEqual(handleInput(on.ui, '\x1b[<0;3;7M\x1b[<0;3;7m', ctx).actions, [
    { click: { x: 3, y: 7 } },
  ])
  assert.deepEqual(handleInput(on.ui, '\x1b[<65;3;7M', ctx).actions, [{ scroll: 3 }])
  // a right click or a drag is not a click
  assert.deepEqual(handleInput(on.ui, '\x1b[<2;3;7M\x1b[<32;3;7M', ctx).actions, [])
})

// --- pane rendering and hit-testing

const data = {
  title: 'feat-x test tickets',
  issueBase: 'https://github.com/o/r/issues',
  groups: [
    {
      title: 'NEED YOUR VERDICT',
      cards: [
        { n: 117, title: 'Release', need: 'Ship it?', steps: ['Open it'] },
        { n: 118, title: 'No ask', where: 'Agent has it.' },
      ],
    },
    {
      title: 'OPEN',
      cards: [
        { n: 120, title: 'Other', need: 'Pick A or B?' },
        { title: 'Not started', cards: [103] },
      ],
    },
  ],
}
const strip = (s) =>
  s.replace(/\x1b\]8;;[^\x1b]*\x1b\\/g, '').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')

test('needCards lists cards with a need in screen order', () => {
  assert.deepEqual(needCards(data), [117, 120])
})

test('buildPage: #n link hits, buttons only in mouse mode, sent ✓ under the card', () => {
  const plain = buildPage(data, { width: 60 })
  assert.ok(!plain.body.some((l) => strip(l).includes('[yes]')))
  const p = buildPage(data, {
    width: 60,
    mouse: true,
    selected: 117,
    sent: { 120: { text: 'B please', state: 'sent' } },
  })
  const titleLine = p.anchors[117]
  assert.match(strip(p.body[titleLine]), /^#117 +Release/)
  const yes = p.hits.find((h) => h.action === 'yes' && h.n === 117)
  assert.equal(strip(p.body[yes.line]).slice(yes.from, yes.to), '[yes]')
  const reply = p.hits.find((h) => h.action === 'reply' && h.n === 117)
  assert.equal(strip(p.body[reply.line]).slice(reply.from, reply.to), '[reply]')
  assert.ok(!p.hits.some((h) => h.n === 118 && h.action !== 'open'))
  assert.ok(p.body.some((l) => strip(l) === '  sent ✓ B please'))
  // hit-testing: body starts on screen row 2 at line `top`; columns are 1-based on screen
  assert.equal(hitTest(p.hits, { x: 3, y: yes.line + 2 }, { top: 0, viewH: 100 }).action, 'yes')
  assert.equal(hitTest(p.hits, { x: 3, y: yes.line + 2 - 5 }, { top: 5, viewH: 100 }).action, 'yes')
  assert.equal(
    hitTest(p.hits, { x: 2, y: titleLine + 2 }, { top: 0, viewH: 100 }).url,
    'https://github.com/o/r/issues/117',
  )
  assert.equal(hitTest(p.hits, { x: 40, y: titleLine + 2 }, { top: 0, viewH: 100 }), null)
  assert.equal(hitTest(p.hits, { x: 3, y: 1 }, { top: 0, viewH: 100 }), null)
})

test('failed sends say so; the footer shows keys, mouse mode and unsigned replies', () => {
  const p = buildPage(data, {
    width: 60,
    sent: { 117: { text: 'yes', state: 'failed', error: 'HTTP 401' } },
  })
  assert.ok(p.body.some((l) => strip(l).includes('not sent to GitHub: HTTP 401')))
  assert.match(strip(footerText({ mouse: false, signed: true })), /y yes · r reply · m mouse off/)
  assert.match(strip(footerText({ mouse: true, signed: false })), /mouse ON.*replies UNSIGNED/)
  assert.match(
    strip(footerText({ reply: { n: 5, text: 'ok' } })),
    /^reply #5: ok +Enter sends · Esc cancels/,
  )
})

test('only web links open from the pane', () => {
  assert.equal(safeUrl('https://github.com/o/r/issues/1'), 'https://github.com/o/r/issues/1')
  assert.equal(safeUrl('file:///etc/passwd'), null)
  assert.equal(safeUrl('-a Terminal'), null)
})
