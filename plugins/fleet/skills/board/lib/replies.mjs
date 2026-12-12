// Signed replies from the /board watch pane (#186).
//
// The pane holds a private Ed25519 key that agents can't read (macOS Keychain, Linux secret-tool, else a 0600
// file) and appends one signed JSON line per answer to `.fleet/board/<state>.replies.jsonl`. `watch.mjs`
// verifies each new line with the pinned public key (`~/.config/fleet/board-reply.pub`) and reports it.
// Agents are kept from the key, the public key file and `board reply-setup` by the agent guard: policy, not a
// sandbox (same-user processes).
import { spawnSync } from 'node:child_process'
import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign,
  verify,
} from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const KEYCHAIN_SERVICE = 'fleet-board-reply'
export const MAX_AGE_MS = 10 * 60 * 1000
export const MAX_TEXT = 1000

const configDir = (home = os.homedir()) => path.join(home, '.config', 'fleet')
export const publicKeyPath = (home) => path.join(configDir(home), 'board-reply.pub')
/** Linux without secret-tool only: a weaker 0600 file in its own folder (a credential store to the guard). */
export const keyFilePath = (home) => path.join(configDir(home), 'board-reply-key', 'private.key')

/** `.fleet/board/feat-x.json` → `.fleet/board/feat-x.replies.jsonl` */
export const repliesPath = (stateFile) =>
  path.join(path.dirname(stateFile), `${path.basename(stateFile, '.json')}.replies.jsonl`)

/** The exact bytes that are signed: fixed key order, nothing else. */
export const payload = ({ n, text, ts, nonce }) => JSON.stringify({ n, text, ts, nonce })

export function generateKeys() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  return {
    /** one line (base64 DER, PKCS#8): safe for `security -w` and secret-tool */
    privateB64: privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64'),
    publicPem: publicKey.export({ format: 'pem', type: 'spki' }),
  }
}

export const privateKeyFrom = (b64) =>
  createPrivateKey({ key: Buffer.from(String(b64).trim(), 'base64'), format: 'der', type: 'pkcs8' })
export const publicKeyFrom = (pem) => createPublicKey(String(pem))

/** A signed reply line (no trailing newline). */
export function signReply(
  privateKey,
  { n, text, ts = new Date().toISOString(), nonce = randomBytes(12).toString('hex') },
) {
  const body = { n: Number(n), text: String(text).slice(0, MAX_TEXT), ts, nonce }
  const sig = sign(null, Buffer.from(payload(body)), privateKey).toString('base64')
  return JSON.stringify({ ...body, sig })
}

/** An unsigned line: the pane has no key; watch reports it as untrusted. */
export const unsignedReply = ({ n, text, ts = new Date().toISOString() }) =>
  JSON.stringify({ n: Number(n), text: String(text).slice(0, MAX_TEXT), ts })

/**
 * One line's verdict. `seen` is the set of nonces already reported.
 * @returns {{ ok: true, n: number, text: string, nonce: string } | { ok: false, n: number | null, why: string }}
 */
export function verifyLine(line, { publicKey, seen = new Set(), now = Date.now() }) {
  let r
  try {
    r = JSON.parse(line)
  } catch {
    return { ok: false, n: null, why: 'not JSON' }
  }
  const n = Number.isInteger(r?.n) && r.n > 0 ? r.n : null
  if (!n || typeof r.text !== 'string' || typeof r.ts !== 'string')
    return { ok: false, n, why: 'malformed' }
  if (!r.sig)
    return { ok: false, n, why: 'unsigned (the pane has no key: run `board reply-setup`)' }
  if (!publicKey)
    return { ok: false, n, why: `no public key at ${publicKeyPath()} (run \`board reply-setup\`)` }
  if (typeof r.nonce !== 'string' || !r.nonce) return { ok: false, n, why: 'malformed' }
  let good = false
  try {
    good = verify(null, Buffer.from(payload(r)), publicKey, Buffer.from(String(r.sig), 'base64'))
  } catch {
    good = false
  }
  if (!good) return { ok: false, n, why: 'bad signature' }
  if (seen.has(r.nonce)) return { ok: false, n, why: 'replayed (already reported)' }
  const age = now - Date.parse(r.ts)
  if (!(age <= MAX_AGE_MS && age >= -60_000))
    return {
      ok: false,
      n,
      why: `stale (${Number.isFinite(age) ? Math.round(age / 60000) : '?'} min old)`,
    }
  return { ok: true, n, text: r.text, nonce: r.nonce }
}

/**
 * The replies file from `offset` on: one report line per complete new line, and the state to keep
 * (`replyOffset`, `replySeen` { nonce: ts }, pruned past the age limit). A file shorter than the offset
 * was replaced: read it from the start.
 */
export function checkReplies(
  text,
  { offset = 0, seen = {}, publicKey, now = Date.now(), oneLine = (s) => s },
) {
  const buf = Buffer.from(text, 'utf8')
  const from = offset > buf.length ? 0 : offset
  const rest = buf.subarray(from).toString('utf8')
  const end = rest.lastIndexOf('\n')
  const complete = end < 0 ? '' : rest.slice(0, end)
  const nextOffset = from + Buffer.byteLength(end < 0 ? '' : rest.slice(0, end + 1))
  const nonces = new Set(Object.keys(seen))
  const kept = Object.fromEntries(
    Object.entries(seen).filter(([, ts]) => now - Date.parse(ts) <= MAX_AGE_MS * 2),
  )
  const lines = []
  for (const line of complete.split('\n')) {
    if (!line.trim()) continue
    const v = verifyLine(line, { publicKey, seen: nonces, now })
    if (v.ok) {
      nonces.add(v.nonce)
      kept[v.nonce] = new Date(now).toISOString()
      lines.push(`REPLY #${v.n} by you (pane): ${oneLine(v.text)}`)
    } else
      lines.push(
        `UNTRUSTED PANE REPLY${v.n ? ` #${v.n}` : ''} — not acted on: ${v.why}; the person's GitHub comment (if any) is the record`,
      )
  }
  return { lines, offset: nextOffset, seen: kept }
}

export function readPublicKey(home) {
  try {
    return publicKeyFrom(fs.readFileSync(publicKeyPath(home), 'utf8'))
  } catch {
    return null
  }
}

const has = (bin, run) => run('sh', ['-c', `command -v ${bin}`]).status === 0

const defaultRun = (cmd, args, input) =>
  spawnSync(cmd, args, {
    encoding: 'utf8',
    input,
    stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
  })

/**
 * The pane's private key: Keychain (macOS), secret-tool (Linux), else the 0600 file. null when none is set up.
 * deps: { platform, run(cmd, args, input) → { status, stdout }, home, user }
 */
export function loadPrivateKey({
  platform = process.platform,
  run = defaultRun,
  home,
  user = os.userInfo().username,
} = {}) {
  let b64 = null
  if (platform === 'darwin') {
    const r = run('security', ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', user, '-w'])
    if (r.status === 0) b64 = r.stdout
  } else if (has('secret-tool', run)) {
    const r = run('secret-tool', ['lookup', 'service', KEYCHAIN_SERVICE, 'account', user])
    if (r.status === 0 && r.stdout.trim()) b64 = r.stdout
  }
  if (!b64) {
    try {
      b64 = fs.readFileSync(keyFilePath(home), 'utf8')
    } catch {
      return null
    }
  }
  try {
    return privateKeyFrom(b64)
  } catch {
    return null
  }
}

/**
 * `board reply-setup`: a new keypair, the private key where agents can't read it, the public key pinned.
 * Returns { where, publicPath, note? }. Refuses to replace a key unless `force`.
 */
export function setupKeys({
  platform = process.platform,
  run = defaultRun,
  home,
  user = os.userInfo().username,
  force = false,
} = {}) {
  const pub = publicKeyPath(home)
  if (fs.existsSync(pub) && !force)
    throw new Error(`${pub} exists: a key is set up already (--force makes a new one)`)
  const { privateB64, publicPem } = generateKeys()
  let where
  let note
  if (platform === 'darwin') {
    const r = run('security', [
      'add-generic-password',
      '-U',
      '-s',
      KEYCHAIN_SERVICE,
      '-a',
      user,
      '-l',
      'fleet board pane reply key',
      '-w',
      privateB64,
    ])
    if (r.status !== 0)
      throw new Error(`security add-generic-password failed: ${(r.stderr || '').trim()}`)
    where = `macOS Keychain (service ${KEYCHAIN_SERVICE}, account ${user})`
  } else if (has('secret-tool', run)) {
    const r = run(
      'secret-tool',
      ['store', '--label=fleet board pane reply key', 'service', KEYCHAIN_SERVICE, 'account', user],
      privateB64,
    )
    if (r.status !== 0) throw new Error(`secret-tool store failed: ${(r.stderr || '').trim()}`)
    where = `the Secret Service keyring (service ${KEYCHAIN_SERVICE})`
  } else {
    const file = keyFilePath(home)
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
    fs.writeFileSync(file, privateB64 + '\n', { mode: 0o600 })
    fs.chmodSync(file, 0o600)
    where = file
    note =
      'no keyring found: the key is a 0600 file, weaker than a keyring (any process running as you can read it; the agent guard denies agents)'
  }
  fs.mkdirSync(path.dirname(pub), { recursive: true })
  fs.writeFileSync(pub, publicPem, { mode: 0o644 })
  return { where, publicPath: pub, note }
}
