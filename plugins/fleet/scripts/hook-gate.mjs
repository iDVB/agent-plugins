#!/usr/bin/env node
/**
 * Loadout gate for hook TEXT (#236). A launcher that starts a session with a loadout sets:
 *   FLEET_LOADOUT        the loadout name (e.g. `base+browser`)
 *   FLEET_LOADOUT_HOOKS  comma/space list of hook ids whose text that loadout wants (`*` = all)
 *   FLEET_AGENT_NAME, FLEET_COORDINATOR   for the role line
 * A hook whose id is not listed prints nothing. Protections (PreToolUse guards, checkpoint hooks) are never gated:
 * only context text is. No FLEET_LOADOUT_HOOKS (a session started without a loadout) means every hook prints, as today.
 *
 * Text hook ids: `trials`, `usage`, `role`. Run as a script it prints the role line and the skills-off line (SessionStart).
 */
import { fileURLToPath } from 'node:url'
import { isMain } from './lib/is-main.mjs'
import { isCoordinatorSession, selfAddress } from './registry.mjs'

export function hookOn(id, env = process.env) {
  const list = env.FLEET_LOADOUT_HOOKS
  if (list == null) return true
  const ids = list.split(/[\s,]+/).filter(Boolean)
  return ids.includes('*') || ids.includes(id)
}

const LOADOUT_BIN = fileURLToPath(new URL('../bin/loadout', import.meta.url))

/**
 * One line naming this agent, its loadout and its coordinator, and what to do when a task needs something the
 * loadout left out; empty without a loadout. Loadouts save context, they are not a permission boundary (#397, #441):
 * every agent, coordinator or not, finds the layer with `loadout list --brief` and adds it to itself with
 * `loadout add <layer>`, which restarts the session in place with the conversation kept.
 * Who it is (#449): `coordinator@<place>` for a coordinator (its role, or the workspace seat it holds), never a task
 * name it may have inherited; `<task>@<place>` for an agent spawned with one. The place is the one `fleet-msg who`
 * prints (#452: registry selfAddress). `opts`: { cwd, home, seats, run, live } for tests.
 */
export function roleLine(env = process.env, bin = LOADOUT_BIN, { cwd = process.cwd(), home, seats, run, live } = {}) {
  if (!env.FLEET_LOADOUT || !hookOn('role', env)) return ''
  const coordinator = isCoordinatorSession(env, { home, seats })
  const addr = selfAddress({ coordinator, task: coordinator ? null : env.FLEET_AGENT_NAME || null, cwd, env, ...(home ? { home } : {}), ...(run ? { run } : {}), live })
  const who = addr ? `you are ${addr}, ` : ''
  const coord = env.FLEET_COORDINATOR ? `; coordinator ${env.FLEET_COORDINATOR}` : ''
  // four lines, each within the 200-character start-line budget (#236)
  return [
    `Fleet: ${who}loadout ${env.FLEET_LOADOUT}${coord}.`,
    `Missing a skill, MCP or plugin? \`${bin} list --brief\` names the layer;`,
    `\`${bin} add <layer>\` restarts you with it in place, conversation kept. Don't ask around or work around it.`,
    // #446: agents are addressed by role and place, never by a name that drifts
    'Messaging: "the coordinator of feat-cms" is `fleet-msg send coordinator@feat-cms "…"`; `coordinator` alone is yours; `<task>@<place>` an agent; `fleet-msg who` lists all.',
  ].join('\n')
}

/**
 * One line for plugin skills this loadout switched off (`FLEET_SKILLS_OFF`, #228), e.g. a repo with its own board.
 * Not gated: it keeps the session off a skill whose Skill call is denied. Empty when none.
 */
export function skillsOffLine(env = process.env) {
  const off = (env.FLEET_SKILLS_OFF ?? '').split(/[\s,]+/).filter((s) => /^[\w.-]+:[\w.-]+$/.test(s))
  if (!off.length) return ''
  return `Fleet: ${off.join(', ')} ${off.length > 1 ? 'are' : 'is'} off in this repo; use the repo's own skill for that instead.`.slice(0, 200)
}

if (isMain(import.meta.url)) {
  try {
    const out = [roleLine(), skillsOffLine()].filter(Boolean).join('\n')
    if (out) console.log(out)
  } catch {}
}
