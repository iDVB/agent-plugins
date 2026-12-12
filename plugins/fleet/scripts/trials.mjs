#!/usr/bin/env node
/**
 * SessionStart: print the person's active trials and the trial rule (#148), so every agent, in any repo and on
 * any account, uses the new way by default and asks "keep trying, or go back?" instead of silently reverting.
 *
 * The trials live at user level, not in a repo: `$FLEET_TRIALS_FILE`, else
 * `${XDG_CONFIG_HOME:-~/.config}/fleet/trials.md`. Format: one `## <name>` section per trial with a
 * `Status: active | planned | dropped <date> | adopted <date>` line; only `active` sections are printed.
 * Prints one line per active trial (name, since, new way) and the file's path, which holds the rest; this text is
 * re-attached after every compaction, so it stays short. Prints nothing when the file is missing or has no active
 * trial. Never fails the session.
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const RULE =
  'Trials the person agreed to: use the new way by default; say "Trial: <name>" the first time you use one. If the ' +
  'person questions it or asks for the old way, name the trial, what it replaced and since when, and ask "keep ' +
  'trying, or go back?" (go back: switch and set Status "dropped <date>"; adopted: set "adopted <date>" and move ' +
  'the rule into its skill). Each trial\'s "Instead of", "Edge" and setup are in the file: read it when one matters.'

export function trialsPath(env = process.env) {
  if (env.FLEET_TRIALS_FILE) return env.FLEET_TRIALS_FILE
  const base = env.XDG_CONFIG_HOME || join(env.HOME || homedir(), '.config')
  return join(base, 'fleet', 'trials.md')
}

/** Active `## name` sections of a trials file, each trimmed, without its Status line. */
export function activeTrials(text) {
  return text
    .split(/^(?=## )/m)
    .filter((s) => s.startsWith('## ') && /^Status:\s*active\b/im.test(s))
    .map((s) => s.replace(/^Status:.*\n?/im, '').trim())
}

/** One line for an active section: `- name (since <Started>): <New way>`. */
export function summary(section) {
  const name = section.match(/^## (.+)/)?.[1].trim() ?? '?'
  const since = section.match(/^-?\s*Started:\s*(.+)$/im)?.[1].trim()
  const way = section.match(/^-?\s*New way:\s*(.+)$/im)?.[1].trim()
  return `- ${name}${since ? ` (since ${since})` : ''}${way ? `: ${way}` : ''}`
}

export function context(env = process.env) {
  let text
  try {
    text = readFileSync(trialsPath(env), 'utf8')
  } catch {
    return ''
  }
  const active = activeTrials(text)
  if (!active.length) return ''
  return [`Active trials (details: ${trialsPath(env)}):`, RULE, ...active.map(summary)].join('\n')
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    const out = context()
    if (out) console.log(out)
  } catch {}
}
