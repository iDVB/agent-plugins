/**
 * The coordinator's questions for the person (#687): `.fleet/questions/<branch>.json` at the git top level, beside the
 * board state (`.fleet/board/<branch>.json`). The agent writes one question at a time with `board ask` and never
 * reads the file; the pane (status-pane.mjs) draws it at the top, with or without the board.
 *
 *   { session, questions: [{ id: 'q1', text, rec?, card?, at }], next }
 *
 * An answer from the pane is signed with the pane's reply key (lib/replies.mjs) and queued in the coordinator
 * session's fleet inbox (scripts/lib/fleet-inbox.mjs) as `<ms>-<rand>.ans`; that session's own fleet hooks verify it
 * and pass it on as `⟦you⟧ q1: <answer>`. An answer that fails the check is passed on as untrusted, never acted on.
 */
import { randomBytes, sign, verify } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { MAX_AGE_MS, MAX_TEXT } from './replies.mjs'
import { patchState } from './state.mjs'

export const QUESTION_MAX = 400
export const ID = /^q\d{1,6}$/

/** The questions file beside a board state file (`.fleet/board/x.json` → `.fleet/questions/x.json`). */
export const questionsPathFor = (stateFile) =>
  path.join(path.dirname(path.dirname(stateFile)), 'questions', path.basename(stateFile))

export function readQuestions(file) {
  try {
    const q = JSON.parse(fs.readFileSync(file, 'utf8'))
    return { ...q, questions: Array.isArray(q.questions) ? q.questions : [] }
  } catch {
    return { questions: [] }
  }
}

const clean = (k, v, max = QUESTION_MAX) => {
  const s = String(v ?? '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!s) throw new Error(`--${k} is empty`)
  if (s.length > max) throw new Error(`--${k} is over ${max} characters`)
  return s
}

/**
 * Add a question (no id) or change one (id); returns its id. `session` is the asking session, so the pane knows
 * where answers go.
 */
export function ask(file, { id, text, rec, card, session, now = new Date() }) {
  let out
  patchState(file, (cur) => {
    const list = Array.isArray(cur.questions) ? [...cur.questions] : []
    const next = Number.isInteger(cur.next) ? cur.next : 1
    const q = {
      id: id ?? `q${next}`,
      text: clean('text', text),
      ...(rec !== undefined ? { rec: clean('rec', rec) } : {}),
      ...(card !== undefined ? { card: Number(card) } : {}),
      at: now.toISOString(),
    }
    if (q.card !== undefined && !(Number.isInteger(q.card) && q.card > 0)) throw new Error('--card takes an issue number')
    const at = list.findIndex((x) => x.id === q.id)
    if (id && at < 0) throw new Error(`no question ${id}`)
    if (at >= 0) list[at] = q
    else list.push(q)
    out = q.id
    return { questions: list, next: id ? next : next + 1, ...(session ? { session } : {}) }
  })
  return out
}

/** Remove questions by id (`all` removes every one); returns how many went. */
export function clear(file, ids, { all = false } = {}) {
  let gone = 0
  patchState(file, (cur) => {
    const list = Array.isArray(cur.questions) ? cur.questions : []
    const keep = all ? [] : list.filter((q) => !ids.includes(q.id))
    gone = list.length - keep.length
    return { questions: keep }
  })
  return gone
}

/** The exact signed bytes of an answer: fixed key order. */
export const answerPayload = ({ q, text, ts, nonce }) => JSON.stringify({ q, text, ts, nonce })

export function signAnswer(
  privateKey,
  { q, text, ts = new Date().toISOString(), nonce = randomBytes(12).toString('hex') },
) {
  const body = { q: String(q), text: String(text).slice(0, MAX_TEXT), ts, nonce }
  return JSON.stringify({ ...body, sig: sign(null, Buffer.from(answerPayload(body)), privateKey).toString('base64') })
}

/**
 * One answer's line for the session, verified: `⟦you⟧ q1: yes`, or an untrusted line that says why. Each answer file
 * is read once (the inbox claims it), so no replay set is needed beyond the age limit.
 */
export function answerLine(raw, { publicKey, now = Date.now() }) {
  let r
  try {
    r = JSON.parse(raw)
  } catch {
    return 'UNTRUSTED pane answer (not JSON): not acted on'
  }
  const q = typeof r?.q === 'string' && ID.test(r.q) ? r.q : null
  const why = (w) => `UNTRUSTED pane answer${q ? ` ${q}` : ''} (${w}): not acted on; ask the person in chat`
  if (!q || typeof r.text !== 'string' || typeof r.ts !== 'string' || typeof r.nonce !== 'string')
    return why('malformed')
  if (!r.sig) return why('unsigned: the person runs `board reply-setup`')
  if (!publicKey) return why('no pinned public key: the person runs `board reply-setup`')
  let good = false
  try {
    good = verify(null, Buffer.from(answerPayload(r)), publicKey, Buffer.from(String(r.sig), 'base64'))
  } catch {}
  if (!good) return why('bad signature')
  const age = now - Date.parse(r.ts)
  if (!(age <= MAX_AGE_MS * 6 && age >= -60_000)) return why('stale')
  // a multi-line answer keeps its lines, indented under the first
  const text = r.text.replace(/\r\n?/g, '\n').trim().split('\n').map((l) => l.replace(/[ \t]+/g, ' ').trim()).join('\n  ')
  return `⟦you⟧ ${q}: ${text}`
}
