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

export function hookOn(id, env = process.env) {
  const list = env.FLEET_LOADOUT_HOOKS
  if (list == null) return true
  const ids = list.split(/[\s,]+/).filter(Boolean)
  return ids.includes('*') || ids.includes(id)
}

const LOADOUT_BIN = fileURLToPath(new URL('../bin/loadout', import.meta.url))

/**
 * One line naming this agent, its loadout and its coordinator, and what to do when a task needs something the
 * loadout left out; empty without a loadout. Loadouts save context, they are not a permission boundary (#397): a
 * worker asks its coordinator; a session that may start agents (`FLEET_SPAWN`) finds the loadout that has the
 * capability and starts an agent tab on it; any other session tells the person which loadout to start.
 */
export function roleLine(env = process.env, bin = LOADOUT_BIN) {
  if (!env.FLEET_LOADOUT || !hookOn('role', env)) return ''
  const who = env.FLEET_AGENT_NAME ? `you are ${env.FLEET_AGENT_NAME}, ` : ''
  const coord = env.FLEET_COORDINATOR ? `; coordinator ${env.FLEET_COORDINATOR}` : ''
  const head = `Fleet: ${who}loadout ${env.FLEET_LOADOUT}${coord}.`
  if (env.FLEET_COORDINATOR || env.FLEET_ROLE === 'worker')
    return `${head} Missing a skill, MCP or plugin? Ask the coordinator; never widen your own.`.slice(0, 200)
  const find = `Loadouts save context, they don't limit what you may do: when a task needs a skill, MCP or plugin you lack (e.g. sending a Slack message), \`${bin} list --brief\` names the loadout that has it;`
  // #396: the short launcher form is the one way to name a loadout; Codex has no launcher, so it keeps the long one.
  const codex =
    env.FLEET_HARNESS === 'codex' || (!env.FLEET_HARNESS && !env.CLAUDECODE && Boolean(env.CODEX_THREAD_ID || env.CODEX_SANDBOX))
  const start = (l) => (codex ? `${bin} exec ${l} -- codex` : `claude -l ${l}`)
  if (env.FLEET_SPAWN)
    return `${head} ${find} start an agent tab on it and hand it that task; don't refuse or ask the person to do it. Restart this session as itself: \`${codex ? start(env.FLEET_LOADOUT) : `claude -l ${env.FLEET_LOADOUT} -c`}\`.`
  return `${head} ${find} tell the person to start a session on it (\`${start('+<that loadout>')}\`).`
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
