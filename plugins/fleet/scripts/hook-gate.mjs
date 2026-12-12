#!/usr/bin/env node
/**
 * Loadout gate for hook TEXT (#236). A launcher that starts a session with a loadout sets:
 *   FLEET_LOADOUT        the loadout name (e.g. `base+browser`)
 *   FLEET_LOADOUT_HOOKS  comma/space list of hook ids whose text that loadout wants (`*` = all)
 *   FLEET_AGENT_NAME, FLEET_COORDINATOR   for the role line
 * A hook whose id is not listed prints nothing. Protections (PreToolUse guards, checkpoint hooks) are never gated:
 * only context text is. No FLEET_LOADOUT_HOOKS (a session started without a loadout) means every hook prints, as today.
 *
 * Text hook ids: `trials`, `usage`, `role`. Run as a script it prints the role line (SessionStart).
 */
export function hookOn(id, env = process.env) {
  const list = env.FLEET_LOADOUT_HOOKS
  if (list == null) return true
  const ids = list.split(/[\s,]+/).filter(Boolean)
  return ids.includes('*') || ids.includes(id)
}

/** One line (≤200 chars) naming this agent, its loadout and its coordinator; empty without a loadout. */
export function roleLine(env = process.env) {
  if (!env.FLEET_LOADOUT || !hookOn('role', env)) return ''
  const who = env.FLEET_AGENT_NAME ? `you are ${env.FLEET_AGENT_NAME}, ` : ''
  const coord = env.FLEET_COORDINATOR ? `; coordinator ${env.FLEET_COORDINATOR}` : ''
  return `Fleet: ${who}loadout ${env.FLEET_LOADOUT}${coord}. Missing a skill, MCP or plugin? Ask the coordinator; never widen your own.`.slice(0, 200)
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    const out = roleLine()
    if (out) console.log(out)
  } catch {}
}
