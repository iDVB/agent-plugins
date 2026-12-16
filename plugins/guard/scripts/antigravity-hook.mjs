#!/usr/bin/env node
/**
 * Antigravity CLI (`agy`) adapter for guard's hooks (root `hooks.json`, Antigravity's named-hook format). Input is
 * `{toolCall: {name, args}, cwd}` (shell = `run_command` with `args.CommandLine`, MCP tools `mcp_<server>_<tool>`);
 * PreToolUse answers `{decision, reason}`; SessionStart answers `{injectSteps: [{systemMessage: {systemMessage}}]}`.
 *
 * The decision is `pretooluse.mjs`'s (#440): its ask becomes `force_ask` (every time, ignoring "Always Allow": a merge
 * into main needs a fresh yes). No objection is `ask`, Antigravity's normal approval flow: it has no "no opinion"
 * (`{}` is a deny). The adapter never answers `allow` or `deny`, and its own errors are `ask` too.
 *
 *   node ./scripts/antigravity-hook.mjs pre       PreToolUse
 *   node ./scripts/antigravity-hook.mjs session   SessionStart (Doppler hint)
 */
import { decide } from '../secret-guard/pretooluse.mjs'
import { isMain } from '../tools/lib/is-main.mjs'
import { context as dopplerContext } from './doppler-context.mjs'

/** No objection, in Antigravity terms. */
export const PASS = Object.freeze({ decision: 'ask' })

/** Antigravity tool call → the Claude shape `pretooluse.mjs` reads. */
export function toToolCall(input = {}) {
  const name = String(input.toolCall?.name ?? '')
  const args = input.toolCall?.args ?? {}
  if (name === 'run_command') return { toolName: 'Bash', toolInput: { command: String(args.CommandLine ?? '') } }
  if (name.startsWith('mcp_') && !name.startsWith('mcp__')) {
    // mcp_<server>_<tool>: the tool is the known name at the end (merge_pull_request), the rest is the server
    const m = name.slice(4).match(/^(.*)_(merge_pull_request)$/)
    return { toolName: m ? `mcp__${m[1]}__${m[2]}` : `mcp__${name.slice(4)}`, toolInput: args }
  }
  return { toolName: name, toolInput: args }
}

/** @param {{ read?: Function }} [deps] */
export function handle(mode, input, env = process.env, deps = {}) {
  const cwd = typeof input.cwd === 'string' && input.cwd ? input.cwd : (input.workspacePaths?.[0] ?? process.cwd())
  if (mode === 'pre') {
    const { toolName, toolInput } = toToolCall(input)
    const out = decide({ tool_name: toolName, tool_input: toolInput, cwd }, { read: deps.read })
    const h = out?.hookSpecificOutput
    return h?.permissionDecision === 'ask' ? { decision: 'force_ask', reason: h.permissionDecisionReason } : PASS
  }
  if (mode === 'session') {
    const text = dopplerContext(env.CLAUDE_PROJECT_DIR || cwd)
    return text ? { injectSteps: [{ systemMessage: { systemMessage: text } }] } : {}
  }
  return {}
}

if (isMain(import.meta.url)) {
  const mode = process.argv[2] ?? ''
  let raw = ''
  for await (const chunk of process.stdin) raw += chunk
  let out
  try {
    out = handle(mode, JSON.parse(raw || '{}'))
  } catch {
    out = mode === 'pre' ? PASS : {}
  }
  process.stdout.write(JSON.stringify(out))
}
