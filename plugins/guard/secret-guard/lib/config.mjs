/**
 * Where the repo's settings live: `fleet.config.json` at or above a folder (the fleet, guard and extras plugins read
 * it) and the `doppler.yaml` that marks a repo keeping its secrets in Doppler.
 */
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

export const CONFIG_FILE = 'fleet.config.json'

/** `name` at or above `start`, or null. */
export function findUp(start, name) {
  let dir = start ? resolve(start) : null
  for (let i = 0; dir && i < 40; i++) {
    const file = join(dir, name)
    if (existsSync(file)) return file
    const up = dirname(dir)
    if (up === dir) break
    dir = up
  }
  return null
}

/** `fleet.config.json` at or above `start`, or null. */
export const findRepoConfig = (start) => findUp(start, CONFIG_FILE)

/** The repo's `doppler.yaml` (what `doppler setup` writes), or null: its presence means the doppler skill applies. */
export const findDopplerYaml = (start) => findUp(start, 'doppler.yaml')
