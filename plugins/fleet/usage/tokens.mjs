#!/usr/bin/env node
/**
 * fleet usage token counts: today's and the trailing week's token use of one account, counted from the
 * transcripts on disk. For seats that have no 5h or weekly window (usage-based plans), so every account
 * shows something: `W day 15M · wk 293M`. No credential, no network.
 *
 *   tokens.mjs --refresh    scan and write acct/<key>.tokens.json (the collector starts this, detached)
 *   tokens.mjs              scan and print the counts as JSON, writing nothing but the scan cache
 *
 * The account is the one in CLAUDE_CONFIG_DIR, as for the collector.
 *
 * What is counted: input + output + both cache legs of every API call in the window, one call per
 * `requestId`. Claude Code writes one transcript record per content block of a response, and each carries
 * the whole call's usage, so summing records would multiply real use by the block count. Subagent
 * transcripts (<session>/subagents/*.jsonl) are counted with the session that started them.
 *
 * Whose transcripts: two accounts can share one projects folder (a symlink). A transcript there says
 * nothing about which account paid for it, so in a shared folder only sessions the collector recorded
 * under THIS account are counted, and the rest are skipped rather than shown as this account's use.
 *
 * Cost: transcripts are append-only, so a cache beside the result remembers how far each file was read
 * and the calls found so far. A refresh reads only what was appended since the last one.
 */
import { spawn } from 'node:child_process'
import { closeSync, mkdirSync, openSync, readSync, readdirSync, realpathSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { accountKey, configDirOf, loadConfig, paths, readJson, sessionRecords, tokensFile, writeJson } from './lib.mjs'

export const TOKENS_DAYS = 7
/** How old the counts may get before a rendering session starts a refresh. */
export const TOKENS_TTL_MS = 2 * 60_000
/** A refresh that never reported back blocks the next one this long. */
export const CLAIM_MS = 2 * 60_000

const SELF = fileURLToPath(import.meta.url)
const CHUNK = 1 << 20

export const tokensCacheFile = (state, key) => join(state, 'acct', `${key}.tokens-cache.json`)
export const tokensLockFile = (state, key) => join(state, 'acct', `${key}.tokens.lock`)

/** The start of the local day `now` falls in. */
export function dayStartOf(now) {
  const midnight = new Date(now)
  midnight.setHours(0, 0, 0, 0)
  return midnight.getTime()
}

function realOr(path) {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

/** Transcripts written since `since`: `{ path, session, size }`, subagent transcripts under their session. */
export function transcriptFiles(projectsDir, since) {
  const out = []
  const add = (path, session) => {
    try {
      const st = statSync(path)
      if (st.isFile() && st.mtimeMs >= since) out.push({ path, session, size: st.size })
    } catch {
      // deleted meanwhile
    }
  }
  let projects
  try {
    projects = readdirSync(projectsDir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const project of projects) {
    if (!project.isDirectory() && !project.isSymbolicLink()) continue
    const dir = join(projectsDir, project.name)
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (entry.name.endsWith('.jsonl')) add(join(dir, entry.name), entry.name.slice(0, -6))
      else if (entry.isDirectory()) {
        const sub = join(dir, entry.name, 'subagents')
        let names
        try {
          names = readdirSync(sub)
        } catch {
          continue
        }
        for (const name of names) if (name.endsWith('.jsonl')) add(join(sub, name), entry.name)
      }
    }
  }
  return out
}

/** One transcript line → `[seconds, tokens, request id | 0]`, or null when it is not a billed call. */
function callOf(line) {
  if (line.indexOf('"usage"') === -1) return null
  let rec
  try {
    rec = JSON.parse(line.toString('utf8'))
  } catch {
    return null
  }
  const u = rec?.message?.usage
  if (!u || typeof u !== 'object') return null
  const t = Date.parse(rec.timestamp)
  if (!Number.isFinite(t)) return null
  const n = (Number(u.input_tokens) || 0) + (Number(u.output_tokens) || 0) + (Number(u.cache_creation_input_tokens) || 0) + (Number(u.cache_read_input_tokens) || 0)
  return [Math.floor(t / 1000), n, typeof rec.requestId === 'string' && rec.requestId ? rec.requestId : 0]
}

/**
 * Read the complete lines of a transcript from byte `from` up to `size`. Returns the calls found and the
 * offset after the last complete line (a half-written last line is left for the next read), or null when
 * the file can't be read.
 */
export function scanFile(path, from, size) {
  let fd
  try {
    fd = openSync(path, 'r')
  } catch {
    return null
  }
  const calls = []
  try {
    const chunk = Buffer.allocUnsafe(CHUNK)
    let pos = from
    let offset = from
    let parts = []
    while (pos < size) {
      const n = readSync(fd, chunk, 0, Math.min(CHUNK, size - pos), pos)
      if (n <= 0) break
      let start = 0
      for (;;) {
        const nl = chunk.indexOf(10, start)
        if (nl === -1 || nl >= n) break
        const piece = chunk.subarray(start, nl)
        const call = callOf(parts.length ? Buffer.concat([...parts, piece]) : piece)
        if (call) calls.push(call)
        parts = []
        start = nl + 1
        offset = pos + start
      }
      if (start < n) parts.push(Buffer.from(chunk.subarray(start, n)))
      pos += n
    }
    return { calls, offset }
  } catch {
    return null
  } finally {
    closeSync(fd)
  }
}

/**
 * Count one account's tokens. `cache` is the previous scan (or null); the returned cache replaces it.
 * @returns {{ totals: { day, week, dayStart, calls, sessions, skipped, shared }, cache: object, dirty: boolean }}
 */
export function scan({ configDir, key, config, state, cache = null, now = Date.now() }) {
  const since = now - TOKENS_DAYS * 86_400_000
  const sinceSec = Math.floor(since / 1000)
  const dayStart = dayStartOf(now)
  const projects = join(configDir, 'projects')
  const real = realOr(projects)
  const shared = config.accounts.some((a) => a.key !== key && realOr(join(a.configDir, 'projects')) === real)
  const mine = shared ? new Set(sessionRecords(state).filter((r) => r.key === key).map((r) => r.id)) : null

  const old = cache?.v === 1 && cache.files && typeof cache.files === 'object' ? cache.files : {}
  const files = {}
  const sessions = new Set()
  const skipped = new Set()
  let dirty = false
  for (const file of transcriptFiles(projects, since)) {
    if (mine && !mine.has(file.session)) {
      skipped.add(file.session)
      continue
    }
    sessions.add(file.session)
    const prev = old[file.path]
    const known = prev && Array.isArray(prev.calls) && Number.isInteger(prev.offset) && prev.size <= file.size
    let entry = known ? prev : { size: 0, offset: 0, calls: [] }
    if (!known || prev.size !== file.size) {
      const read = scanFile(file.path, entry.offset, file.size)
      if (read) {
        entry = { size: file.size, offset: read.offset, calls: entry.calls.concat(read.calls) }
        dirty = true
      }
    }
    const kept = entry.calls.filter((c) => c[0] >= sinceSec)
    if (kept.length !== entry.calls.length) {
      entry = { ...entry, calls: kept }
      dirty = true
    }
    files[file.path] = entry
  }
  if (Object.keys(old).some((path) => !(path in files))) dirty = true

  let day = 0
  let week = 0
  let calls = 0
  const seen = new Set()
  for (const entry of Object.values(files)) {
    for (const [sec, n, id] of entry.calls) {
      if (id) {
        if (seen.has(id)) continue
        seen.add(id)
      }
      calls++
      week += n
      if (sec * 1000 >= dayStart) day += n
    }
  }
  return {
    totals: { day, week, dayStart, calls, sessions: sessions.size, skipped: skipped.size, shared },
    cache: { v: 1, files },
    dirty,
  }
}

/** Scan the account in this environment and write its counts. Returns the totals. */
export function refresh({ env = process.env, now = Date.now(), write = true } = {}) {
  const p = paths(env)
  const configDir = configDirOf(env)
  const key = accountKey(configDir, p.home)
  const cacheFile = tokensCacheFile(p.state, key)
  const { totals, cache, dirty } = scan({ configDir, key, config: loadConfig(env), state: p.state, cache: readJson(cacheFile), now })
  if (dirty) writeJson(cacheFile, cache)
  if (write) writeJson(tokensFile(p.state, key), { v: 1, ...totals, at: now })
  return totals
}

/**
 * Start a detached refresh when the counts are older than the TTL and nobody else is at it. Called by the
 * collector on a render, so it does one stat and at most one spawn, and never waits.
 */
export function maybeRefresh({ env = process.env, state, key, now = Date.now() }) {
  const at = Number(readJson(tokensFile(state, key))?.at) || 0
  if (now - at < TOKENS_TTL_MS) return false
  const lock = tokensLockFile(state, key)
  try {
    if (now - statSync(lock).mtimeMs < CLAIM_MS) return false
    unlinkSync(lock)
  } catch {
    // no claim standing
  }
  try {
    mkdirSync(dirname(lock), { recursive: true, mode: 0o700 })
    writeFileSync(lock, String(process.pid), { flag: 'wx', mode: 0o600 })
  } catch {
    return false
  }
  try {
    spawn(process.execPath, [SELF, '--refresh'], { detached: true, stdio: 'ignore', env }).unref()
    return true
  } catch {
    return false
  }
}

export function main(argv = process.argv.slice(2), env = process.env) {
  const p = paths(env)
  const key = accountKey(configDirOf(env), p.home)
  if (argv.includes('--refresh')) {
    try {
      refresh({ env })
    } finally {
      try {
        unlinkSync(tokensLockFile(p.state, key))
      } catch {
        // started by hand, without a claim
      }
    }
    return 0
  }
  process.stdout.write(JSON.stringify(refresh({ env, write: false })) + '\n')
  return 0
}

/** Started as a script? Real paths, so a symlinked plugins folder still runs main (#382). Inline: the runtime copy stands alone. */
const isMain = () => {
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (isMain()) {
  try {
    process.exitCode = main()
  } catch {
    process.exitCode = 0
  }
}
