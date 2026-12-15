#!/usr/bin/env node
/**
 * session-tokens: how much context a Claude Code session holds now, from the last assistant turn's usage in its
 * transcript (input + cache read + cache creation). /park uses it to choose how /unpark brings an agent back.
 *
 *   session-tokens <session id>     (Herdr: `herdr agent get <name>` → .result.agent.agent_session.value)
 *
 * Prints the number. Exit 3 when no transcript or no usage line is found. Reads only
 * `${CLAUDE_CONFIG_DIR:-~/.claude}/projects/<any>/<id>.jsonl`.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { isMain } from './lib/is-main.mjs'

export function transcriptPath(id, env = process.env) {
  if (!/^[0-9a-f-]{8,64}$/i.test(id)) return null
  const root = join(env.CLAUDE_CONFIG_DIR || join(env.HOME || homedir(), '.claude'), 'projects')
  let dirs = []
  try {
    dirs = readdirSync(root)
  } catch {
    return null
  }
  for (const d of dirs) {
    const f = join(root, d, `${id}.jsonl`)
    if (existsSync(f)) return f
  }
  return null
}

/** Context tokens at the last assistant turn of a transcript's text, or null. */
export function contextTokens(text) {
  const lines = text.trimEnd().split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('"usage"')) continue
    try {
      const u = JSON.parse(lines[i])?.message?.usage
      if (u) return (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0)
    } catch {}
  }
  return null
}

if (isMain(import.meta.url)) {
  const f = transcriptPath(process.argv[2] ?? '')
  const n = f ? contextTokens(readFileSync(f, 'utf8')) : null
  if (n == null) {
    console.error('session-tokens: no transcript with usage for that session id')
    process.exit(3)
  }
  console.log(n)
}
