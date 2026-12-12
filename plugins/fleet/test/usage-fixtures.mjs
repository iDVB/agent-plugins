/**
 * A throwaway machine for the usage tests: a home dir, pinned config / state / runtime dirs, config dirs
 * for made-up accounts and a stand-in `herdr`. Nothing here touches the real home.
 */
import { execFileSync } from 'node:child_process'
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { accountKey, slugOf } from '../usage/lib.mjs'

export const USAGE_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'usage')
export const NOW = Date.parse('2026-03-01T12:00:00Z')
export const MIN = 60_000
export const HOUR = 60 * MIN

/** A status-line-shaped window: `pct` used, resetting `inMs` after `now`. */
export const win = (pct, inMs, now = NOW) => ({ used_percentage: pct, resets_at: Math.round((now + inMs) / 1000) })

/** One transcript record of an API call: `tokens` split over the four usage fields. */
export function call(requestId, at, tokens = 1000) {
  const usage = { input_tokens: 1, output_tokens: 9, cache_creation_input_tokens: 90, cache_read_input_tokens: tokens - 100 }
  return { type: 'assistant', timestamp: new Date(at).toISOString(), requestId, message: { model: 'some-model', usage } }
}

/** Wait until no detached token scan is running in the sandbox (the collector starts them). */
export async function settle(box, timeoutMs = 10_000) {
  const started = Date.now()
  for (;;) {
    let busy = false
    try {
      busy = readdirSync(join(box.state, 'acct')).some((name) => name.endsWith('.tokens.lock'))
    } catch {
      // nothing was started
    }
    if (!busy) return
    if (Date.now() - started > timeoutMs) throw new Error('a token scan did not finish')
    await new Promise((r) => setTimeout(r, 20))
  }
}

export function sandbox() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'fleet-usage-')))
  const home = join(root, 'home')
  const state = join(root, 'state')
  const runtime = join(root, 'runtime')
  const configFile = join(root, 'config', 'accounts.json')
  for (const dir of [home, state, runtime, dirname(configFile)]) mkdirSync(dir, { recursive: true })
  const herdrLog = () => {
    try {
      return readFileSync(join(root, 'herdr-calls.log'), 'utf8').split('\n').filter(Boolean)
    } catch {
      return []
    }
  }
  /** Only what a pinned launcher sets: no PATH, no HOME. */
  const pinned = { FLEET_ACCOUNTS_FILE: configFile, FLEET_USAGE_STATE_DIR: state, FLEET_USAGE_RUNTIME_DIR: runtime }

  const box = {
    root,
    home,
    state,
    runtime,
    configFile,
    pinned,
    /** A session's environment, with everything setup looks at kept inside the sandbox. */
    env: { ...pinned, HOME: home, HERDR_CONFIG_PATH: join(root, 'herdr-config', 'config.toml'), FLEET_MANAGED_SETTINGS: join(root, 'managed-settings.json'), FLEET_HERDR_BIN: join(root, 'no-herdr') },
    herdrConfig: join(root, 'herdr-config', 'config.toml'),
    /** A config dir under the sandbox home: `account('work')` → ~/.claude-work. */
    account(name) {
      const dir = join(home, name ? `.claude-${name}` : '.claude')
      mkdirSync(dir, { recursive: true })
      return { dir, key: accountKey(dir, home) }
    },
    /** Sign a config dir in: writes the part of `.claude.json` setup reads (and a decoy it must not use). */
    login(account, { type = 'claude_max', seat, orgName = 'Someone', email = 'someone@example.com', orgId = '11111111-2222-3333-4444-555555555555', folders = [] } = {}) {
      const file = account.dir === join(home, '.claude') ? join(home, '.claude.json') : join(account.dir, '.claude.json')
      const oauthAccount = { organizationType: type, seatTier: seat, organizationName: orgName, emailAddress: email, organizationUuid: orgId }
      writeFileSync(file, JSON.stringify({ oauthAccount, projects: Object.fromEntries(folders.map((f) => [f, {}])), mcpServers: { decoy: { env: { TOKEN: 'never-read' } } } }))
    },
    /** Write an account's settings.json: an object, or the exact text. */
    settings(account, value) {
      writeFileSync(join(account.dir, 'settings.json'), typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n')
      return join(account.dir, 'settings.json')
    },
    writeHerdrConfig(text) {
      mkdirSync(join(root, 'herdr-config'), { recursive: true })
      writeFileSync(join(root, 'herdr-config', 'config.toml'), text)
    },
    writeConfig(config) {
      writeFileSync(configFile, JSON.stringify(config))
    },
    writeManifest(manifest) {
      writeFileSync(join(runtime, 'manifest.json'), JSON.stringify(manifest))
    },
    /**
     * Append records to a session's transcript under an account (`sub`: a subagent of that session).
     * Returns the file path.
     */
    transcript(account, cwd, session, records, { sub = null, raw = null } = {}) {
      const dir = sub ? join(account.dir, 'projects', slugOf(cwd), session, 'subagents') : join(account.dir, 'projects', slugOf(cwd))
      mkdirSync(dir, { recursive: true })
      const file = join(dir, sub ? `agent-${sub}.jsonl` : `${session}.jsonl`)
      appendFileSync(file, raw ?? records.map((r) => JSON.stringify(r) + '\n').join(''))
      return file
    },
    /** Mark a folder as used under an account at `at` (a transcript in its projects folder). */
    usedIn(account, cwd, at) {
      const dir = join(account.dir, 'projects', slugOf(cwd))
      mkdirSync(dir, { recursive: true })
      const file = join(dir, 's.jsonl')
      writeFileSync(file, '')
      utimesSync(file, at / 1000, at / 1000)
      utimesSync(dir, at / 1000, at / 1000)
    },
    /** The `pane report-metadata` calls the stand-in herdr got so far, as argument strings. */
    herdrCalls() {
      return herdrLog().filter((line) => line.startsWith('pane report-metadata '))
    },
    /** How many times the stand-in herdr was asked for the focused pane. */
    herdrAsked() {
      return herdrLog().filter((line) => line === 'pane current').length
    },
    /**
     * A stand-in herdr. `pane` is what `pane current` reports as the focused pane; called with a pane id in
     * its environment it reports that pane instead, as the real one does. `hang` makes it sleep.
     *
     * It is run once here before it is handed out. macOS checks a new executable the first time it runs,
     * one at a time: about 0.1 s on a quiet machine and 3 s with thirty test processes going, which is longer
     * than the second the footer gives Herdr. A real herdr is never new; neither is this one after the run.
     */
    herdr({ pane = null, hang = false } = {}) {
      const file = join(root, 'herdr')
      const focused = JSON.stringify({ result: { pane } })
      const self = JSON.stringify({ result: { pane: { pane_id: 'calling-pane', agent: 'claude' } } })
      // every call is written down, one per line, for herdrCalls() and herdrAsked()
      const log = `printf '%s\\n' "$*" >> '${join(root, 'herdr-calls.log')}'\n[ "$2" = report-metadata ] && exit 0`
      const answer = hang ? 'exec /bin/sleep 20' : `if [ -n "\${HERDR_PANE_ID:-}" ]; then printf '%s' '${self}'; else printf '%s' '${focused}'; fi`
      const body = `${log}\n${answer}`
      writeFileSync(file, `#!/bin/sh\n[ "$1" = --warm ] && exit 0\n${body}\n`)
      chmodSync(file, 0o755)
      execFileSync(file, ['--warm'], { stdio: 'ignore' })
      return file
    },
  }
  return box
}
