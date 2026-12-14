#!/usr/bin/env node
/**
 * SessionStart (#384): one line when this folder starts sessions on a loadout but this session skipped the launcher
 * (a pane whose shell started before the fleet block went into the rc file, `command claude`, an IDE start). Without
 * it such a session runs every installed plugin, skill and server, silently.
 *
 * Prints nothing when: the session has a loadout (FLEET_LOADOUT), the person turned the launcher off for this shell
 * (FLEET_LAUNCHER=off), the source is not `startup`, or the launcher wouldn't apply here (no fleet checkout or install
 * for this folder: findFleet in bin/fleet-claude.mjs). Claude Code only: Codex has no launcher function to skip.
 *
 *   node loadout-skipped.mjs     reads the hook input (JSON) on stdin
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { findFleet } from '../bin/fleet-claude.mjs'
import { loadLayers, resolveLoadout } from './loadout-resolve.mjs'
import { BEGIN, detectShell, rcFile } from './loadout-setup.mjs'

/**
 * The warning line, or ''.
 * @param {{ source?: string, cwd?: string }} input the SessionStart hook input
 * @param {{ env?: object, home?: string, readFile?: (f: string) => string, find?: Function }} [opts]
 */
export function skippedLine(input = {}, { env = process.env, home = homedir(), readFile = (f) => readFileSync(f, 'utf8'), find = findFleet } = {}) {
  if (env.FLEET_LOADOUT || env.FLEET_LAUNCHER === 'off') return ''
  if (input.source && input.source !== 'startup') return ''
  const cwd = input.cwd || process.cwd()
  if (!find({ cwd, env, home })) return ''
  let name = null
  try {
    const r = resolveLoadout(loadLayers({ cwd, home, env }), { role: env.FLEET_ROLE })
    if (!r.errors.length) name = r.name
  } catch {}
  const shell = detectShell(env)
  const rc = rcFile(shell, home)
  let setUp = false
  try {
    setUp = readFile(rc).split('\n').includes(BEGIN)
  } catch {}
  const picks = name ? ` (this folder picks ${name})` : ''
  const fix = setUp
    ? `Fix: run \`exec ${shell}\` in this pane (its shell started before the fleet block in ${rc}), then start a fresh \`claude\``
    : 'Fix: run /fleet:loadout setup once, then a fresh `claude` from a new shell'
  return `Fleet: this session was not started through the fleet launcher, so it runs without its loadout${picks}. ${fix}. Details: /fleet:loadout now. Tell the person.`
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    let input = {}
    try {
      input = JSON.parse(readFileSync(0, 'utf8') || '{}')
    } catch {}
    const line = skippedLine(input)
    if (line) console.log(line)
  } catch {}
}
