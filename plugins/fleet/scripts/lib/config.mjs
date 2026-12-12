/**
 * fleet's own config reader: the nearest `fleet.config.json` at or above the project dir, else
 * `~/.config/fleet/config.json`. Read-only and forgiving: a missing or unreadable file gives `{}`.
 * (The guard plugin has its own stricter reader, which fails closed; fleet's hooks only need a few
 * workflow keys and never block on config.)
 */
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

export const CONFIG_FILE = 'fleet.config.json'

/** `fleet.config.json` at or above `start`, or null. */
export function findRepoConfig(start) {
  let dir = start ? resolve(start) : null
  for (let i = 0; dir && i < 40; i++) {
    const file = join(dir, CONFIG_FILE)
    if (existsSync(file)) return file
    const up = dirname(dir)
    if (up === dir) break
    dir = up
  }
  return null
}

function read(file) {
  try {
    const value = JSON.parse(readFileSync(file, 'utf8'))
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  } catch {
    return {}
  }
}

/** The repo's config, else the user's, else `{}`. */
export function loadFleetConfig({ start = process.env.CLAUDE_PROJECT_DIR || process.cwd(), home = homedir() } = {}) {
  const repo = findRepoConfig(start)
  if (repo) return read(repo)
  const user = join(home, '.config', 'fleet', 'config.json')
  return existsSync(user) ? read(user) : {}
}

/** A list of non-empty strings under `guard.<key>` (fleet reads a few workflow aliases from there). */
export function guardList(config, key) {
  const v = config?.guard?.[key]
  return Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x) : []
}
