#!/usr/bin/env node
/**
 * Antigravity CLI (`agy`) adapter for fleet's hooks (root `hooks.json`, Antigravity's named-hook format).
 * Antigravity's hook contract differs from Claude Code's and Codex's: input is
 * `{toolCall: {name, args}}` (shell = `run_command`, command in `args.CommandLine`), PreToolUse answers
 * `{decision: 'allow'|'deny'|'ask', reason}`, SessionStart answers `{injectSteps: [{systemMessage: {systemMessage}}]}`.
 * The decisions themselves come from the same scripts Claude Code and Codex run.
 *
 *   node ./scripts/antigravity-hook.mjs input-guard   PreToolUse, matcher run_command
 *   node ./scripts/antigravity-hook.mjs trials        SessionStart
 *
 * PreToolUse must always name a decision: agy 1.5.19 reads `{}` or an empty decision as a deny with no reason.
 * No objection (or an error of its own) answers `ask`, which is agy's normal permission flow (it respects
 * "Always Allow"); never `allow`, which would skip the person's own approval settings.
 */
import { pathToFileURL } from 'node:url'

import { decide as inputGuard } from './herdr-input-guard.mjs'
import { startText as trialsContext } from './trials.mjs'

/** Antigravity tool call → the Claude/Codex shape the shared scripts read. */
export function toToolCall(input = {}) {
  const call = input.toolCall ?? {}
  const args = call.args ?? {}
  if (call.name === 'run_command') return { toolName: 'Bash', toolInput: { command: String(args.CommandLine ?? '') } }
  return { toolName: call.name, toolInput: args }
}

export const NO_OBJECTION = Object.freeze({ decision: 'ask' })

/**
 * @param {string} mode
 * @param {Record<string, any>} input
 * @param {NodeJS.ProcessEnv} env
 * @param {{ isFocused?: (target: string) => boolean }} [deps]
 */
export function handle(mode, input, env, deps = {}) {
  if (mode === 'input-guard') {
    const { toolName, toolInput } = toToolCall(input)
    const { verdict, reason } = inputGuard({ toolName, toolInput, env, ...deps })
    return verdict === 'deny' ? { decision: 'deny', reason } : NO_OBJECTION
  }
  if (mode === 'trials') {
    const text = trialsContext(env)
    return text ? { injectSteps: [{ systemMessage: { systemMessage: text } }] } : {}
  }
  return {}
}

async function main() {
  let raw = ''
  for await (const chunk of process.stdin) raw += chunk
  const mode = process.argv[2] ?? ''
  const fallback = mode === 'input-guard' ? NO_OBJECTION : {}
  let out = fallback
  try {
    out = handle(mode, JSON.parse(raw || '{}'), process.env)
  } catch {
    out = fallback
  }
  process.stdout.write(JSON.stringify(out))
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch(() => process.stdout.write(JSON.stringify(process.argv[2] === 'input-guard' ? NO_OBJECTION : {})))
}
