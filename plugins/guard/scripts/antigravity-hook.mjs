#!/usr/bin/env node
/**
 * Antigravity CLI (`agy`) adapter for guard's hooks (root `hooks.json`, Antigravity's named-hook format).
 * Antigravity's hook contract differs from Claude Code's and Codex's: input is `{toolCall: {name, args}, cwd}`
 * (shell = `run_command` with `args.CommandLine`; file tools `view_file`, `write_to_file`,
 * `replace_file_content`, …), PreToolUse answers `{decision: 'allow'|'deny'|'ask'|'force_ask', reason,
 * overwrite}` (overwrite = a shallow merge into args), PostToolUse can only answer `{}`, SessionStart answers
 * `{injectSteps: [{systemMessage: {systemMessage}}]}`. Hooks run in the plugin folder; `cwd` in the input is
 * the agent's directory.
 *
 * The decisions come from the same scripts Claude Code runs: this maps the call to Claude's shape, runs
 * `secret-guard/pretooluse.mjs` in the agent's directory (and `scripts/cloudflare-mcp-guard.mjs` for a Cloudflare MCP
 * tool, #196), and maps the answer back. A guard ask is
 * `force_ask` (every time, ignoring "Always Allow": a merge needs a fresh yes); no objection is `ask`
 * (Antigravity has no "no opinion": `{}` is a deny). The guard never answers `allow`.
 *
 *   node ./scripts/antigravity-hook.mjs pre       PreToolUse
 *   node ./scripts/antigravity-hook.mjs session   SessionStart (self-test, Doppler hint)
 *
 * Fails CLOSED in `pre`: any error of its own denies.
 */
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { isCloudflareTool } from './cloudflare-mcp-guard.mjs'
import { context as dopplerContext } from './doppler-context.mjs'

const GUARD = join(dirname(fileURLToPath(import.meta.url)), '..')
const PRE = join(GUARD, 'secret-guard', 'pretooluse.mjs')
const CLOUDFLARE = join(GUARD, 'scripts', 'cloudflare-mcp-guard.mjs')
const SELFTEST = join(GUARD, 'secret-guard', 'selftest.sh')

/** Antigravity tool names the PreToolUse hook is registered for (hooks.json matcher). */
export const MATCHER =
  'run_command|write_to_file|replace_file_content|multi_replace_file_content|view_file|view_file_outline|view_code_item|grep_search|list_dir|find_by_name|mcp_.*'

const str = (v) => (typeof v === 'string' ? v : undefined)

/** Text an edit tool writes: its replacement content and every chunk's. */
function replacements(args) {
  const chunks = Array.isArray(args.ReplacementChunks) ? args.ReplacementChunks : []
  return [args.ReplacementContent, ...chunks.map((c) => c?.ReplacementContent)]
    .filter((v) => typeof v === 'string')
    .join('\n')
}

/** Antigravity tool call → the Claude shape the guard scripts read. */
export function toToolCall(input = {}) {
  const call = input.toolCall ?? {}
  const args = call.args ?? {}
  const name = String(call.name ?? '')
  switch (name) {
    case 'run_command':
      return { toolName: 'Bash', toolInput: { command: String(args.CommandLine ?? '') } }
    case 'write_to_file':
      return {
        toolName: 'Write',
        toolInput: { file_path: str(args.TargetFile), content: str(args.CodeContent) ?? '' },
      }
    case 'replace_file_content':
    case 'multi_replace_file_content':
      return {
        toolName: 'Edit',
        toolInput: { file_path: str(args.TargetFile), new_string: replacements(args) },
      }
    case 'view_file':
    case 'view_file_outline':
    case 'view_code_item':
      return {
        toolName: 'Read',
        toolInput: { file_path: str(args.AbsolutePath) ?? str(args.File) ?? str(args.TargetFile) },
      }
    case 'grep_search':
      return {
        toolName: 'Grep',
        toolInput: { path: str(args.SearchPath) ?? str(args.SearchDirectory) },
      }
    case 'list_dir':
      return { toolName: 'Glob', toolInput: { path: str(args.DirectoryPath) } }
    case 'find_by_name':
      return {
        toolName: 'Glob',
        toolInput: { path: str(args.SearchDirectory), pattern: str(args.Pattern) },
      }
  }
  // MCP tools are `mcp_<server>_<tool>`: the guard's MCP rules read `mcp__…` names.
  if (name.startsWith('mcp_') && !name.startsWith('mcp__'))
    return { toolName: `mcp__${name.slice(4)}`, toolInput: args }
  return { toolName: name, toolInput: args }
}

/** The guard's Claude answer → Antigravity's. */
export function fromClaude(out, toolName) {
  const h = out?.hookSpecificOutput ?? {}
  const overwrite =
    toolName === 'Bash' && typeof h.updatedInput?.command === 'string'
      ? { overwrite: { CommandLine: h.updatedInput.command } }
      : {}
  if (h.permissionDecision === 'deny')
    return { decision: 'deny', reason: h.permissionDecisionReason ?? 'guard: blocked' }
  if (h.permissionDecision === 'ask')
    return {
      decision: 'force_ask',
      reason: h.permissionDecisionReason ?? 'guard: confirm first',
      ...overwrite,
    }
  // No objection, maybe a rewrite. Antigravity reads a missing or empty decision as a deny (live test,
  // agy 1.5.19), and `allow` would skip the person's approval, so `ask`: the normal permission flow
  // (it respects the person's "Always Allow" choices).
  return { ...PASS, ...overwrite }
}

/** No objection, in Antigravity terms. */
export const PASS = Object.freeze({ decision: 'ask' })

/**
 * @param {string} mode
 * @param {Record<string, any>} input
 * @param {NodeJS.ProcessEnv} env
 * @param {{ runPre?: (event: object, cwd: string, env: NodeJS.ProcessEnv) => string, runSelftest?: () => string }} [deps]
 */
export function handle(mode, input, env, deps = {}) {
  const cwd =
    typeof input.cwd === 'string' && input.cwd
      ? input.cwd
      : (input.workspacePaths?.[0] ?? process.cwd())
  const childEnv = { ...env, CLAUDE_PROJECT_DIR: env.CLAUDE_PROJECT_DIR || cwd }
  if (mode === 'pre') {
    const { toolName, toolInput } = toToolCall(input)
    const event = {
      hook_event_name: 'PreToolUse',
      tool_name: toolName,
      tool_input: toolInput,
      cwd,
      session_id: input.conversationId,
    }
    // Cloudflare MCP tools also go through the Cloudflare guard, as in Claude Code's hooks.json; its deny wins.
    if (isCloudflareTool(toolName)) {
      const cf = (deps.runCloudflare ?? runCloudflare)(event, cwd, childEnv)
      const answer = cf.trim() ? JSON.parse(cf) : {}
      if (answer.hookSpecificOutput?.permissionDecision === 'deny') return fromClaude(answer, toolName)
    }
    const raw = (deps.runPre ?? runPre)(event, cwd, childEnv)
    return fromClaude(raw.trim() ? JSON.parse(raw) : {}, toolName)
  }
  if (mode === 'session') {
    const text = [
      (deps.runSelftest ?? runSelftest)().trim(),
      dopplerContext(childEnv.CLAUDE_PROJECT_DIR),
    ]
      .filter(Boolean)
      .join('\n\n')
    return text ? { injectSteps: [{ systemMessage: { systemMessage: text } }] } : {}
  }
  return {}
}

function runPre(event, cwd, env) {
  return runScript(PRE, event, cwd, env)
}

function runCloudflare(event, cwd, env) {
  return runScript(CLOUDFLARE, event, cwd, env)
}

function runScript(script, event, cwd, env) {
  const r = spawnSync(process.execPath, [script], {
    input: JSON.stringify(event),
    cwd,
    env,
    encoding: 'utf8',
    timeout: 14000,
  })
  if (r.error || r.status !== 0)
    throw new Error(`${script.split('/').pop()} failed: ${r.error?.message ?? `exit ${r.status}`}`)
  return r.stdout
}

function runSelftest() {
  const r = spawnSync('sh', [SELFTEST], { encoding: 'utf8', timeout: 18000 })
  return (
    r.stdout ||
    (r.status === 0
      ? ''
      : `SECRET-GUARD SELF-TEST could not run (${r.error?.message ?? `exit ${r.status}`}). Tell the user.`)
  )
}

async function main() {
  const mode = process.argv[2] ?? ''
  let raw = ''
  for await (const chunk of process.stdin) raw += chunk
  let out
  try {
    out = handle(mode, JSON.parse(raw || '{}'), process.env)
  } catch (err) {
    out =
      mode === 'pre'
        ? {
            decision: 'deny',
            reason: `guard: the Antigravity adapter hit an error, so the call is denied (fail-closed): ${err instanceof Error ? err.message : String(err)}`,
          }
        : {}
  }
  process.stdout.write(JSON.stringify(out))
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch(() =>
    process.stdout.write(
      process.argv[2] === 'pre'
        ? JSON.stringify({ decision: 'deny', reason: 'guard: adapter error (fail-closed)' })
        : '{}',
    ),
  )
}
