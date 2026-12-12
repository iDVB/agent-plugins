#!/usr/bin/env node
/**
 * SessionStart: print the person's active trials and the trial rule (#148), so every agent, in any repo and on
 * any account, uses the new way by default and asks "keep trying, or go back?" instead of silently reverting.
 *
 * The trials live at user level, not in a repo: `$FLEET_TRIALS_FILE`, else
 * `${XDG_CONFIG_HOME:-~/.config}/fleet/trials.md`. Format: one `## <name>` section per trial with a
 * `Status: active | planned | dropped <date> | adopted <date>` line; only `active` sections are printed.
 * Prints nothing when the file is missing or has no active trial. Never fails the session.
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const RULE =
  'These are trials the person agreed to. Use the new way by default. The first time you use one in a session, ' +
  'say so in one line starting "Trial:". If the person questions it or tells you to do it the old way, don\'t ' +
  'silently comply and don\'t argue: name the trial, say what it replaced and since when, and ask "keep trying, ' +
  'or go back?". On "go back", switch at once and set its Status to "dropped <date>" in the trials file. On ' +
  '"keep", carry on. When the person says a trial is now the normal way, set "adopted <date>" and move the rule ' +
  'into the skill it belongs to.'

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

export function context(env = process.env) {
  let text
  try {
    text = readFileSync(trialsPath(env), 'utf8')
  } catch {
    return ''
  }
  const active = activeTrials(text)
  if (!active.length) return ''
  return [`Active trials (${trialsPath(env)}):`, RULE, '', ...active].join('\n')
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    const out = context()
    if (out) console.log(out)
  } catch {}
}
