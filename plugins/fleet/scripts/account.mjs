#!/usr/bin/env node
/**
 * account (#450): which Claude account fleet starts and restarts sessions on, chosen once per account group and read
 * at launch time, never taken from the shell's inherited CLAUDE_CONFIG_DIR.
 *
 * Why: a Herdr pane's shell keeps the CLAUDE_CONFIG_DIR it started with. `loadout restart` and `loadout add` relaunch
 * through that shell (`loadout exec … -- claude`, which runs the binary, not a shell function), so after an account
 * switch they came back on the old account. Now `loadout exec` asks `launchAccount` first.
 *
 * Accounts: the usage accounts.json (`usage/lib.mjs` loadConfig: id, label, configDir, group). An account without a
 * group is in group `default`. A session moves only within its group (a work account never turns into a personal one).
 *
 * The choice: `~/.config/fleet/account-choice.json` (FLEET_ACCOUNT_CHOICE_FILE in tests):
 *   { "choice": { "<group>": "<account id>" },
 *     "links":  { "<group>": { "file": "<plain-text file>", "names": { "<account id>": "<name in that file>" } } } }
 * A link shares the choice with an outside switcher (a shell function that keeps one bucket name in a file): fleet
 * reads and writes that file instead of `choice[group]`, so both agree. No choice for a group: launches keep the
 * account they would have used.
 *
 *   loadout account [<id>]   (loadout.mjs) list accounts and live sessions; with an id, choose it and move this repo's
 *                            live sessions to it
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

import { configDirOf, expandHome, loadConfig, normalizeDir, paths, readSession, tildify } from '../usage/lib.mjs'

export const DEFAULT_GROUP = 'default'
export const groupOf = (a) => a?.group ?? DEFAULT_GROUP

const homeOf = (env, home) => home ?? env.HOME ?? homedir()
/** The env with HOME set to `home` (tests pass a scratch home; paths() reads HOME). */
const withHome = (env, home) => (home ? { ...env, HOME: home } : env)

/** The choice file's path. */
export function choiceFile(env = process.env, home) {
  return env.FLEET_ACCOUNT_CHOICE_FILE || join(dirname(paths(withHome(env, home)).config), 'account-choice.json')
}

function readJsonObj(file) {
  try {
    const v = JSON.parse(readFileSync(file, 'utf8'))
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null
  } catch {
    return null
  }
}

function writeAtomic(file, text) {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, text)
  renameSync(tmp, file)
}

/** The accounts config (loadConfig) with the env's HOME. */
export const accountsConfig = (env = process.env, home) => loadConfig(withHome(env, home))

/** The account whose config dir is `dir`, or null. */
export function accountOfDir(config, dir, home) {
  if (!dir) return null
  const want = normalizeDir(dir, home)
  return config.accounts.find((a) => a.configDir === want) ?? null
}

/** The chosen account id for a group, or null; `via` says where it was read. */
export function readChoice(config, group, { env = process.env, home } = {}) {
  const h = homeOf(env, home)
  const file = choiceFile(env, h)
  const raw = readJsonObj(file) ?? {}
  const link = raw.links?.[group]
  if (link && typeof link.file === 'string' && link.file) {
    const linked = expandHome(link.file, h)
    let name = null
    try {
      name = readFileSync(linked, 'utf8').trim() || null
    } catch {}
    if (!name) return { id: null, via: linked }
    const names = link.names && typeof link.names === 'object' ? link.names : {}
    const id = Object.entries(names).find(([, n]) => n === name)?.[0] ?? name
    return { id: config.accounts.some((a) => a.id === id && groupOf(a) === group) ? id : null, via: linked, unknown: config.accounts.some((a) => a.id === id) ? null : name }
  }
  const id = typeof raw.choice?.[group] === 'string' ? raw.choice[group] : null
  return { id: config.accounts.some((a) => a.id === id && groupOf(a) === group) ? id : null, via: file }
}

/** Set a group's choice (the linked file when the group has one). Returns the file written. */
export function writeChoice(config, account, { env = process.env, home } = {}) {
  const h = homeOf(env, home)
  const group = groupOf(account)
  const file = choiceFile(env, h)
  const raw = readJsonObj(file) ?? {}
  const link = raw.links?.[group]
  if (link && typeof link.file === 'string' && link.file) {
    const linked = expandHome(link.file, h)
    const name = link.names?.[account.id] ?? account.id
    writeAtomic(linked, `${name}\n`)
    return linked
  }
  const next = { ...raw, choice: { ...(raw.choice ?? {}), [group]: account.id } }
  writeAtomic(file, `${JSON.stringify(next, null, 2)}\n`)
  return file
}

/** The env a Claude Code process needs to run on `account`: CLAUDE_CONFIG_DIR set, or removed for `~/.claude`. */
export function envFor(account, env = process.env, home) {
  const h = homeOf(env, home)
  const out = { ...env }
  if (account.configDir === normalizeDir(join(h, '.claude'), h)) delete out.CLAUDE_CONFIG_DIR
  else out.CLAUDE_CONFIG_DIR = account.configDir
  return out
}

/**
 * The account a launch from this env should use (#450): the choice for the group of the account the env points at.
 * Returns null when no accounts are configured, the env's config dir is no known account (an explicit dir is left
 * alone), or the group has no choice. Otherwise { from, to, group, changed, env, via }.
 */
export function launchAccount({ env = process.env, home } = {}) {
  const h = homeOf(env, home)
  const config = accountsConfig(env, h)
  if (!config.configured) return null
  const from = accountOfDir(config, configDirOf({ ...env, HOME: h }), h)
  if (!from) return null
  const group = groupOf(from)
  const { id, via } = readChoice(config, group, { env, home: h })
  if (!id) return null
  const to = config.accounts.find((a) => a.id === id)
  return { from, to, group, changed: to.configDir !== from.configDir, env: envFor(to, env, h), via }
}

/** How an account is named in lines: `personal (~/.claude)`. */
export const accountName = (a, home = homedir()) => (a ? `${a.id} (${tildify(a.configDir, home)})` : 'unknown')

/**
 * The config dir a session ran on: its registry record's `configDir` (fleet 0.43.0+), else the usage collector's
 * session record. Null when neither knows.
 */
export function sessionConfigDir(session, { rec = null, env = process.env, home } = {}) {
  if (rec?.configDir) return rec.configDir
  const s = session ? readSession(paths(withHome(env, home)).state, session) : null
  return s?.configDir ?? null
}
