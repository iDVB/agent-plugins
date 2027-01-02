#!/usr/bin/env node
/**
 * fleet usage API reader: the Fable weekly cap, which only Claude's usage API carries (the status line input has
 * just the 5h and weekly windows).
 *
 * OFF unless the person opts an account in: `"usageApi": ["personal"]` in ~/.config/fleet/accounts.json (or
 * `true` for every account). It is the one place fleet reads a credential: the account's own OAuth access token,
 * read-only, from `<config dir>/.credentials.json` or the macOS Keychain entry Claude Code keeps for that config
 * dir. The token goes in one request header to api.anthropic.com and nowhere else: never printed, logged or
 * written. What is kept is only the Fable window, in acct/<key>.api.json.
 *
 *   api.mjs --refresh <config dir>   fetch once and write the result (the footer starts this, detached)
 *
 * At most one fetch per account every 5 minutes; a failure backs off (5 min, doubling to an hour, never under
 * the server's Retry-After), so a pane repainting every 15 s never hammers the endpoint.
 */
import { createHash } from 'node:crypto'
import { execFileSync, spawn } from 'node:child_process'
import { mkdirSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { request } from 'node:https'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { accountKey, paths, readJson } from './lib.mjs'

const SELF = fileURLToPath(import.meta.url)
export const API_TTL_MS = 5 * 60_000
const CLAIM_MS = 2 * 60_000
const BACKOFF_BASE_MS = 5 * 60_000
const BACKOFF_MAX_MS = 60 * 60_000
const RETRY_FLOOR_MS = 60_000

export const apiFile = (state, key) => join(state, 'acct', `${key}.api.json`)
const retryFile = (state, key) => join(state, 'acct', `${key}.api-retry.json`)
const claimFile = (state, key) => join(state, 'acct', `${key}.api.lock`)

/** Whether the person opted this account in (`usageApi`: true, or a list of account ids). */
export function apiEnabled(config, account) {
  const v = config?.usageApi
  return v === true || (Array.isArray(v) && v.includes(account?.id))
}

/** The Keychain entries Claude Code may keep a config dir's login under. */
export function keychainServices(configDir, home) {
  if (resolve(configDir) === resolve(join(home, '.claude'))) return ['Claude Code-credentials', 'Claude Code']
  const suffix = `-${createHash('sha256').update(configDir).digest('hex').slice(0, 8)}`
  // only its own: falling back to the default entry would show another account's numbers under this one's name
  return [`Claude Code-credentials${suffix}`]
}

/** The live OAuth access token for a config dir, or null. Read-only; never touches auth. */
export function readToken(configDir, { home, platform = process.platform, readFile = readFileSync, keychain = keychainRead, now = Date.now() } = {}) {
  const fromRecord = (raw) => {
    try {
      const o = JSON.parse(raw)?.claudeAiOauth
      if (!o?.accessToken) return null
      if (o.expiresAt && now >= o.expiresAt) return null
      return o.accessToken
    } catch {
      return null
    }
  }
  try {
    const t = fromRecord(readFile(join(configDir, '.credentials.json'), 'utf8'))
    if (t) return t
  } catch {
    // no file: the usual case on macOS
  }
  if (platform !== 'darwin') return null
  for (const service of keychainServices(configDir, home)) {
    const t = fromRecord(keychain(service) ?? '')
    if (t) return t
  }
  return null
}

function keychainRead(service) {
  try {
    return execFileSync('/usr/bin/security', ['find-generic-password', '-s', service, '-w'], { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch {
    return null
  }
}

/** One GET of the usage API. Always resolves: { status, data, retryAfterMs }; status 0 = no response. */
export function fetchUsage(token) {
  return new Promise((done) => {
    const none = { status: 0, data: null, retryAfterMs: null }
    const req = request(
      { hostname: 'api.anthropic.com', path: '/api/oauth/usage', method: 'GET', timeout: 8000, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'anthropic-beta': 'oauth-2025-04-20' } },
      (res) => {
        let body = ''
        res.on('data', (d) => (body += d))
        res.on('end', () => {
          let data = null
          if (res.statusCode === 200) {
            try {
              data = JSON.parse(body)
            } catch {
              // a 200 that cannot be read counts as a failure
            }
          }
          const ra = String(res.headers?.['retry-after'] ?? '').trim()
          const retryAfterMs = /^\d+(\.\d+)?$/.test(ra) ? Number(ra) * 1000 : Number.isFinite(Date.parse(ra)) ? Math.max(0, Date.parse(ra) - Date.now()) : null
          done({ status: data ? 200 : res.statusCode || 0, data, retryAfterMs })
        })
      },
    )
    req.on('timeout', () => req.destroy())
    req.on('error', () => done(none))
    req.end()
  })
}

/** The Fable window from a usage API body: { pct, reset, active } or null when the plan has none. */
export function fableOf(data) {
  const list = Array.isArray(data?.limits) ? data.limits : []
  const hit = list.find((l) => String(l?.scope?.model?.display_name || '').toLowerCase() === 'fable')
  if (!hit) return null
  const pct = Number.isFinite(hit.percent) ? hit.percent : Number.isFinite(hit.utilization) ? hit.utilization : null
  if (pct === null) return null
  return { pct, reset: hit.resets_at ?? null, active: hit.is_active !== false }
}

/** Whether a refresh may start now: the reading is old, no back-off stands, no other refresh holds the claim. */
export function due(state, key, now = Date.now()) {
  const at = Number(readJson(apiFile(state, key))?.at) || 0
  if (now - at < API_TTL_MS) return false
  const retry = readJson(retryFile(state, key))
  if (Number(retry?.until) > now) return false
  return true
}

/** Start a detached refresh for this account when one is due. Returns whether one was started. */
export function maybeRefresh({ env = process.env, state, key, configDir, now = Date.now(), start = startDetached }) {
  if (!due(state, key, now)) return false
  const lock = claimFile(state, key)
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
  return start([SELF, '--refresh', configDir], env)
}

function startDetached(args, env) {
  try {
    spawn(process.execPath, args, { detached: true, stdio: 'ignore', env }).unref()
    return true
  } catch {
    return false
  }
}

/** Fetch once and write what it found (or the back-off). The token lives only inside this call. */
export async function refresh({ env = process.env, configDir, now = () => Date.now(), token = readToken, fetch = fetchUsage } = {}) {
  const p = paths(env)
  const key = accountKey(configDir, p.home)
  const write = (file, obj) => {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    writeFileSync(file, `${JSON.stringify(obj)}\n`, { mode: 0o600 })
  }
  try {
    const t = token(configDir, { home: p.home })
    const res = t ? await fetch(t) : { status: 'no-token', data: null, retryAfterMs: null }
    if (res.data) {
      write(apiFile(p.state, key), { v: 1, at: now(), fable: fableOf(res.data) })
      write(retryFile(p.state, key), { failures: 0, status: 200 })
      return res.status
    }
    const failures = (Number(readJson(retryFile(p.state, key))?.failures) || 0) + 1
    const wait = Math.max(Math.min(BACKOFF_BASE_MS * 2 ** (failures - 1), BACKOFF_MAX_MS), res.retryAfterMs ? Math.max(res.retryAfterMs, RETRY_FLOOR_MS) : 0)
    write(retryFile(p.state, key), { failures, status: res.status, until: now() + wait })
    return res.status
  } finally {
    try {
      unlinkSync(claimFile(p.state, key))
    } catch {
      // already gone
    }
  }
}

/** Started as a script? Real paths, so a symlinked plugins folder still runs (#382). */
const isMain = () => {
  try {
    return realpathSync(process.argv[1]) === realpathSync(SELF)
  } catch {
    return false
  }
}

if (isMain() && process.argv[2] === '--refresh' && process.argv[3]) {
  refresh({ configDir: process.argv[3] }).catch(() => {})
}
