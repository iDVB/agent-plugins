// One GitHub poller per machine (#462). Every board pane's refresher and every board watch on this machine asks
// `shared()` for the same data; the first one whose copy is stale takes a lock and calls GitHub, the rest read its
// snapshot from `<state>/fleet/board/`. A GitHub rate limit (403 "rate limit", 429) writes a machine-wide pause, so
// every poller backs off together (Retry-After when given, else 1 minute doubling to 15) instead of dying.
import fs from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'

/** Back-off steps after a rate limit, in ms: 1, 2, 4, 8, then 15 minutes. */
export const RATE_LIMIT_STEPS_MS = [60_000, 120_000, 240_000, 480_000, 900_000]
/** A lock older than this belongs to a poller that died; the next one takes it over. */
export const LOCK_STALE_MS = 120_000

/** `<state>/fleet/board`: `$XDG_STATE_HOME`, else `~/.local/state`; machine-wide, shared by every account. */
export function sharedDir(env = process.env, home = homedir()) {
  return path.join(env.XDG_STATE_HOME || path.join(home, '.local', 'state'), 'fleet', 'board')
}

/** True for GitHub's primary or secondary rate limit (gh reports both as 403 or 429 with "rate limit"). */
export function isRateLimit(err) {
  if (!err) return false
  const text = `${err.message ?? ''} ${err.stderr ?? ''}`
  return err.status === 429 || /rate limit|abuse detection|retry-after/i.test(text)
}

/** Seconds GitHub asked us to wait, when the error says so ("Retry-After: 60", "retry after 60 seconds"). */
export function retryAfterMs(err) {
  const m = /retry[- ]after:?\s*(\d+)/i.exec(`${err?.message ?? ''} ${err?.stderr ?? ''}`)
  return m ? Number(m[1]) * 1000 : null
}

export class RateLimited extends Error {
  constructor(until, cause) {
    super(
      `GitHub rate limit: polls paused machine-wide until ${new Date(until).toISOString().slice(11, 16)} UTC`,
    )
    this.name = 'RateLimited'
    this.until = until
    this.cause = cause
  }
}

const readJson = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(value))
  fs.renameSync(tmp, file)
}

const safe = (key) => String(key).replace(/[^\w.-]+/g, '_')

/** The machine-wide pause after a rate limit: { until, step } or null once it has passed. */
export function readPause(dir, now = Date.now()) {
  const p = readJson(path.join(dir, 'pause.json'))
  return p && p.until > now ? p : null
}

/** Records a rate limit: the next step of the back-off (or GitHub's Retry-After). Returns the pause. */
export function notePause(dir, err, now = Date.now()) {
  const last = readJson(path.join(dir, 'pause.json'))
  // Steps grow only while limits keep coming; a quiet half hour starts over at one minute.
  const step =
    last && now - last.until < 1_800_000
      ? Math.min((last.step ?? 0) + 1, RATE_LIMIT_STEPS_MS.length - 1)
      : 0
  const until = now + (retryAfterMs(err) ?? RATE_LIMIT_STEPS_MS[step])
  const pause = { until, step, at: now }
  writeJson(path.join(dir, 'pause.json'), pause)
  return pause
}

function takeLock(file, now) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, String(now), { flag: 'wx' })
    return true
  } catch (e) {
    if (e.code !== 'EEXIST') return true // no lock possible: poll anyway rather than stall
    const at = Number(fs.readFileSync(file, 'utf8')) || 0
    if (now - at < LOCK_STALE_MS) return false
    fs.writeFileSync(file, String(now))
    return true
  }
}

/**
 * The value for `key`, at most `ttlMs` old, fetched by one poller on the machine. opts: { ttlMs, fetch: async () =>
 * value, accept(value) (false: this copy can't answer the caller, e.g. its window starts too late), dir, now() }.
 * Returns { value, at } (`at`: when GitHub was read). A rate limit throws RateLimited (callers wait `until`); while a
 * pause is on, a usable copy is returned however old it is.
 */
export async function shared(
  key,
  { ttlMs, fetch, accept = () => true, dir = sharedDir(), now = () => Date.now() },
) {
  const file = path.join(dir, `${safe(key)}.json`)
  const lock = `${file}.lock`
  const cached = readJson(file)
  const usable = cached && accept(cached.value) ? cached : null
  const t = now()
  if (usable && t - usable.at < ttlMs) return usable
  const pause = readPause(dir, t)
  if (pause) {
    if (usable) return usable
    throw new RateLimited(pause.until)
  }
  const owned = takeLock(lock, t)
  if (!owned && usable) return usable
  try {
    const value = await fetch()
    const out = { at: t, value }
    writeJson(file, out)
    return out
  } catch (err) {
    if (isRateLimit(err)) throw new RateLimited(notePause(dir, err, t).until, err)
    throw err
  } finally {
    if (owned) fs.rmSync(lock, { force: true })
  }
}
