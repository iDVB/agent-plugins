#!/usr/bin/env node
/**
 * fleet usage collector: a wrapper around the Claude Code status line.
 *
 * Claude Code runs the status line inside the session and hands it JSON on stdin (`session_id`, `cwd`,
 * `transcript_path`, and `rate_limits` once the session has had an API response). That is the one place
 * that knows for certain which account a session runs under, so this script writes it down:
 *
 *   session/<session id>.json   this session runs under config dir D, in Herdr pane P
 *   acct/<key>.json             D's 5h and weekly windows, merged with what other sessions on D saw
 *   acct/<key>.tokens.json      for a seat with no such windows: token counts, by a detached tokens.mjs
 *
 * and, inside Herdr, tells Herdr the pane's account and numbers (`$account`, `$usage` for a sidebar row), only
 * when they changed and without waiting for it;
 *
 * then runs the status line it wraps (kept per account in the runtime manifest) with the same stdin, its
 * output passed through untouched. With nothing to wrap it prints a one-line default.
 *
 * It reads no credential and makes no network call, and it only ever writes under its own account's key.
 * A failure to record never costs the status line a paint.
 */
import { spawn } from 'node:child_process'
import { realpathSync, statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import {
  accountKey,
  accountLine,
  accountView,
  configDirOf,
  findHerdr,
  homeOf,
  isSessionId,
  isWindow,
  labelFromDir,
  loadConfig,
  manifestFile,
  noteTold,
  paneReports,
  paneTokens,
  paths,
  publishLimits,
  readJson,
  readSession,
  writeSession,
} from './lib.mjs'
import { maybeRefresh } from './tokens.mjs'

/** When the session last heard from the API: its transcript's last write, never later than now. */
function seenAt(input, now) {
  try {
    const at = statSync(input.transcript_path).mtimeMs
    return Number.isFinite(at) ? Math.min(at, now) : now
  } catch {
    return now
  }
}

/** Write what this render knows. Returns the account it belongs to. */
export function record(input, { env = process.env, now = Date.now() } = {}) {
  const p = paths(env)
  const configDir = configDirOf(env)
  const key = accountKey(configDir, p.home)
  if (input && typeof input === 'object') {
    // the folder the session was started in: what its transcripts are filed under, and where its pane sits
    const cwd = input.workspace?.project_dir || input.workspace?.current_dir || input.cwd
    writeSession({ state: p.state, id: input.session_id, key, configDir, pane: env.HERDR_PANE_ID || null, cwd: typeof cwd === 'string' ? cwd : null, now })
    publishLimits({ state: p.state, key, configDir, rateLimits: input.rate_limits, at: seenAt(input, now), now })
    // a seat with no 5h or weekly window anywhere: have its tokens counted from its transcripts instead
    const rl = input.rate_limits
    if (isSessionId(input.session_id) && !isWindow(rl?.five_hour) && !isWindow(rl?.seven_day)) {
      const view = accountView(p.state, key, now)
      if (!view.five && !view.week) maybeRefresh({ env, state: p.state, key, now })
    }
  }
  return { key, configDir, state: p.state }
}

/** The line printed when there is no status line to wrap: this account's usage, as the footer shows it. */
export function defaultLine({ key, configDir, state }, { env = process.env, now = Date.now() } = {}) {
  const config = loadConfig(env)
  const account = config.accounts.find((a) => a.key === key) ?? { key, label: labelFromDir(configDir) }
  return accountLine(account, { state, now, staleMs: config.footer.staleAfterMinutes * 60_000 })
}

/** Start herdr and leave it: the status line never waits for the sidebar. */
function startDetached(herdr, args, env) {
  try {
    const child = spawn(herdr, args, { detached: true, stdio: 'ignore', env: { ...env, HOME: homeOf(env) } })
    child.on('error', () => {
      // Herdr is gone: the next change tries again
    })
    child.unref()
  } catch {
    // same
  }
}

/**
 * Inside Herdr, tell it this pane's account and numbers so a sidebar row can show them. Sent only when they
 * changed (or are about to expire there). Returns the herdr calls it started.
 */
export function reportPane(mine, input, { env = process.env, now = Date.now(), manifest = null, start = startDetached } = {}) {
  const pane = env.HERDR_PANE_ID
  if (!pane || !isSessionId(input?.session_id)) return []
  const herdr = findHerdr(env, manifest)
  if (!herdr) return []
  const config = loadConfig(env)
  const account = config.accounts.find((a) => a.key === mine.key) ?? { key: mine.key, label: labelFromDir(mine.configDir) }
  const staleMs = config.footer.staleAfterMinutes * 60_000
  const tokens = paneTokens(account, { state: mine.state, now, staleMs })
  // what Herdr was told lives in the session record: with no record there is no memory, and a pane that
  // cannot remember would call Herdr on every paint
  const rec = readSession(mine.state, input.session_id)
  if (!rec) return []
  const { calls, told } = paneReports(rec.told, { pane, tokens, now, usageTtlMs: staleMs })
  if (!told || !noteTold(mine.state, input.session_id, told)) return []
  for (const args of calls) start(herdr, args, env)
  return calls
}

/** Run the wrapped status line with the same stdin. Resolves to its exit code, or null if it could not start. */
function runWrapped(command, raw, env) {
  return new Promise((done) => {
    let child
    try {
      child = spawn('/bin/sh', ['-c', command], { stdio: ['pipe', 'inherit', 'inherit'], env: { ...env, FLEET_USAGE_WRAPPED: '1' } })
    } catch {
      return done(null)
    }
    child.on('error', () => done(null))
    child.on('close', (code) => done(code ?? 0))
    child.stdin.on('error', () => {
      // the wrapped command did not read its input
    })
    child.stdin.end(raw)
  })
}

async function readStdin() {
  if (process.stdin.isTTY) return ''
  let raw = ''
  for await (const chunk of process.stdin) raw += chunk
  return raw
}

export async function main(env = process.env) {
  const raw = await readStdin()
  let input = null
  try {
    input = JSON.parse(raw)
  } catch {
    // not a status line call; still run what we wrap
  }
  const p = paths(env)
  const key = accountKey(configDirOf(env), p.home)
  const manifest = readJson(manifestFile(p.runtime))
  const wrapped = manifest?.wrapped?.[key]
  // FLEET_USAGE_WRAPPED: we are already inside a wrapped command, so wrapping again would loop
  const running = typeof wrapped === 'string' && wrapped.trim() && !env.FLEET_USAGE_WRAPPED ? runWrapped(wrapped, raw, env) : null

  let mine = null
  try {
    mine = record(input, { env })
    reportPane(mine, input, { env, manifest })
  } catch {
    // recording is best effort
  }

  const code = running ? await running : null
  if (code !== null) return code
  try {
    if (mine) process.stdout.write(defaultLine(mine, { env }))
  } catch {
    // an empty status line is better than an error in it
  }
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
  main().then(
    (code) => {
      process.exitCode = code
    },
    () => {
      process.exitCode = 0
    },
  )
}
