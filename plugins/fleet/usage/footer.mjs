#!/usr/bin/env node
/**
 * fleet usage footer: the Herdr tab-bar segment. Prints one line, such as `P 5h 27% · wk 14%`.
 *
 *   footer.mjs          the account behind the focused pane (or every account, with "show": "all")
 *   footer.mjs --all    every configured account: `P 4%·7%  W 12%·30%`
 *   footer.mjs --why    also say, on stderr, which account was chosen and how
 *
 * Herdr runs a command segment on its server, with a minimal environment (no PATH or HOME to count on) and
 * a timeout, every few seconds. So this script only reads small files the collector wrote, starts nothing
 * but `herdr pane current` (given about a second), makes no network call and reads no credential. When
 * Herdr doesn't answer in time it prints the last line it printed, and it always exits 0.
 */
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import {
  HERDR_TIMEOUT_MS,
  accountLine,
  allAccountsLine,
  findHerdr,
  focusedPane,
  lastLineFile,
  loadConfig,
  manifestFile,
  paths,
  readJson,
  resolveAccount,
  writeText,
} from './lib.mjs'
import { apiEnabled, maybeRefresh as maybeRefreshApi } from './api.mjs'

/** How long the last printed line may stand in for a pane lookup that failed. */
const LAST_LINE_MAX_AGE_MS = 10 * 60_000
/** The last line is rewritten this often even when unchanged, so its age means "last good run". */
const LAST_LINE_TOUCH_MS = 60_000

function lastLine(state, now) {
  try {
    const file = lastLineFile(state)
    if (now - statSync(file).mtimeMs > LAST_LINE_MAX_AGE_MS) return null
    return readFileSync(file, 'utf8').split('\n')[0] || null
  } catch {
    return null
  }
}

function remember(state, line, now) {
  try {
    const file = lastLineFile(state)
    let age = Infinity
    let old = null
    try {
      age = now - statSync(file).mtimeMs
      old = readFileSync(file, 'utf8')
    } catch {
      // first run
    }
    if (old !== line + '\n' || age > LAST_LINE_TOUCH_MS) writeText(file, line + '\n')
  } catch {
    // the line still gets printed
  }
}

/** @returns {{ line: string, via: string, account?: string }} */
export function render({
  env = process.env,
  now = Date.now(),
  all = false,
  herdrTimeoutMs = HERDR_TIMEOUT_MS,
} = {}) {
  const p = paths(env)
  const config = loadConfig(env)
  const opts = { state: p.state, now, staleMs: config.footer.staleAfterMinutes * 60_000 }
  if (all || config.footer.show === 'all')
    return { line: allAccountsLine(config, opts), via: 'all' }

  const herdr = findHerdr(env, readJson(manifestFile(p.runtime)))
  const pane = herdr ? focusedPane(herdr, env, herdrTimeoutMs) : null
  if (!pane) {
    const last = lastLine(p.state, now)
    if (last) return { line: last, via: 'last-line' }
  }
  const { account, via } = resolveAccount({ pane, config, state: p.state, home: p.home })
  // the Fable cap: only for an account the person opted in, fetched in the background, never waited for
  if (apiEnabled(config, account) && account.configDir) maybeRefreshApi({ env, state: p.state, key: account.key, configDir: account.configDir, now })
  const line = accountLine(account, { ...opts, defaultId: config.default })
  if (pane) remember(p.state, line, now)
  return { line, via: pane ? via : 'no-herdr', account: account.id }
}

export function main(argv = process.argv.slice(2), env = process.env) {
  let out
  try {
    // FLEET_HERDR_TIMEOUT_MS: tests raise it so a busy machine doesn't time out the stub lookup (#165)
    const ms = Number(env.FLEET_HERDR_TIMEOUT_MS)
    out = render({ env, all: argv.includes('--all'), ...(ms > 0 ? { herdrTimeoutMs: ms } : {}) })
  } catch {
    let line = null
    try {
      line = lastLine(paths(env).state, Date.now())
    } catch {
      // nothing to fall back on
    }
    out = { line: line ?? '', via: 'error' }
  }
  process.stdout.write(out.line)
  if (argv.includes('--why'))
    process.stderr.write(`via=${out.via}${out.account ? ` account=${out.account}` : ''}\n`)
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

if (isMain()) process.exitCode = main()
