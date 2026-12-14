#!/usr/bin/env node
/**
 * PreToolUse hook (matcher `Agent|Task`): inside Herdr, side agents are visible tabs, not
 * `Agent`-tool subagents. A subagent can't have its own loadout (it inherits the parent's plugins,
 * settings, environment and so the guard's spawn list and zones), it stops when its parent session
 * ends, and it isn't in Herdr's sidebar. So inside Herdr this denies the call and names the
 * sanctioned route instead.
 *
 * Allowed through (no output, normal permission flow):
 *  - outside Herdr (HERDR_ENV != 1);
 *  - FLEET_ALLOW_SUBAGENTS=1 (or a configured alias) in the session's env (deliberate opt-out);
 *  - Claude Security's own agents (subagent_type `claude-security:*`): the scan pipeline is
 *    multi-agent by design and runs in its own tab;
 *  - read-only lookup helpers (`Explore`, `web-fetch`, `claude-code-guide`, decided 2026-12-11, #138):
 *    they don't edit files and need nothing beyond the parent's loadout. They may run in the
 *    background (Claude Code starts subagents there by default); they still end with the parent
 *    session (#302).
 *
 * Codex (`spawn_agent`, hooks/codex.json): its subagents get every tool the parent has and there is
 * no read-only type, so inside Herdr every spawn_agent is denied (same override).
 *
 * Only ever denies; never approves. Any error of its own lets the call through (exit 0, no
 * output): this is a workflow rule, not a security boundary.
 */
import { pathToFileURL } from 'node:url'

import { guardList, loadFleetConfig } from './lib/config.mjs'

const OVERRIDE = ['FLEET_ALLOW_SUBAGENTS', ...guardList(loadFleetConfig(), 'allowSubagentsEnv')]

export const ALLOWED_TYPE_PREFIXES = ['claude-security:']

/** Read-only helpers allowed inside Herdr (#138, #302). */
export const READ_ONLY_TYPES = ['Explore', 'web-fetch', 'claude-code-guide']

export const REASON =
  'Inside Herdr, side agents run in a visible, named Herdr tab, not as a hidden Agent-tool subagent. ' +
  'Exception: read-only lookups may use subagent_type Explore, web-fetch or claude-code-guide. ' +
  'Coordinator: open a tab and start the agent there (the `coordinate` skill §5: `herdr tab create --label <name> --no-focus`, ' +
  '`herdr pane run` claude --name <name> with the first prompt as its argument, `herdr agent rename`, then SendMessage). ' +
  'Worker: do not spawn agents; ask your coordinator for a tab with SendMessage. ' +
  'Or do the work yourself. (Override for a session: ' + OVERRIDE.at(-1) + '=1.)'

export const CODEX_REASON =
  'Inside Herdr, side agents run in a visible, named Herdr tab, not as a hidden spawn_agent subagent ' +
  '(Codex subagents get every tool, so none count as read-only lookups). Do the work yourself, or ask the ' +
  'coordinator for a tab (fleet-msg send <coordinator> --from <you> "..."). (Override for a session: ' +
  OVERRIDE.at(-1) + '=1.)'

/**
 * @param {{ toolName?: string, toolInput?: Record<string, unknown>, env: NodeJS.ProcessEnv }} a
 * @returns {'allow' | 'deny'}
 */
export function decide({ toolName, toolInput = {}, env }) {
  const codex = toolName === 'spawn_agent'
  if (toolName !== 'Agent' && toolName !== 'Task' && !codex) return 'allow'
  if (env.HERDR_ENV !== '1') return 'allow'
  if (OVERRIDE.some((n) => env[n] === '1')) return 'allow'
  if (codex) return 'deny'
  const type = typeof toolInput.subagent_type === 'string' ? toolInput.subagent_type : ''
  if (ALLOWED_TYPE_PREFIXES.some((p) => type.startsWith(p))) return 'allow'
  if (READ_ONLY_TYPES.includes(type)) return 'allow'
  return 'deny'
}

async function main() {
  let raw = ''
  for await (const chunk of process.stdin) raw += chunk
  const input = JSON.parse(raw || '{}')
  const verdict = decide({ toolName: input.tool_name, toolInput: input.tool_input, env: process.env })
  if (verdict !== 'deny') return
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: input.tool_name === 'spawn_agent' ? CODEX_REASON : REASON,
      },
    }),
  )
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch(() => process.exit(0))
}
