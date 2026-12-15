#!/usr/bin/env node
/**
 * SessionStart: in a repo with a `doppler.yaml`, tell the agent in one line that secrets live in Doppler and
 * which skill to load; warn when the file points this folder at a prod config. Prints nothing elsewhere.
 */
import { readFileSync } from 'node:fs'
import { dirname } from 'node:path'

import { findDopplerYaml, findRepoConfig } from '../secret-guard/lib/config.mjs'
import { isMain } from '../tools/lib/is-main.mjs'

const PROD = /^(?:prd|prod|production)(?:_[\w-]*)?$/i

/** `setup.project` / `setup.config` from a doppler.yaml (flat or the first entry of a list). */
export function readSetup(text) {
  const pick = (key) => text.match(new RegExp(`^\\s*-?\\s*${key}:\\s*["']?([\\w.-]+)`, 'm'))?.[1] ?? null
  return { project: pick('project'), config: pick('config') }
}

export function context(start) {
  const file = findDopplerYaml(start)
  if (!file) return ''
  let setup = { project: null, config: null }
  try {
    setup = readSetup(readFileSync(file, 'utf8'))
  } catch {}
  let doppler = {}
  try {
    doppler = JSON.parse(readFileSync(findRepoConfig(dirname(file)) ?? '', 'utf8')).doppler ?? {}
  } catch {}
  const helper = typeof doppler.helper === 'string' && doppler.helper ? doppler.helper : 'secret'
  const scope = setup.project && setup.config ? ` (doppler.yaml: ${setup.project}/${setup.config})` : ''
  const lines = [
    `Doppler repo${scope}: never print a secret value; run under ${helper ? `\`${helper} run --\` or ` : ''}\`doppler run --\`. Load guard:doppler for secrets, deploys or auth errors.`,
  ]
  if (setup.config && PROD.test(setup.config)) {
    // #214: no opt-out or prod allowance for the pack (config only adds protection); the fix is the repo's.
    lines.push(
      `- WARNING: doppler.yaml points this folder at ${setup.config}, a prod config: a plain \`doppler run\` here reads prod secrets, and the guard denies agents every prod read. Tell the person once: the fix is to point the root doppler.yaml at a dev config, so prod becomes an explicit \`--config ${setup.config}\` the person runs (\`! <cmd>\`). Until then, agents name a dev config on every command (\`--config dev\`).`,
    )
  }
  return lines.join('\n')
}

if (isMain(import.meta.url)) {
  const out = context(process.env.CLAUDE_PROJECT_DIR || process.cwd())
  if (out) console.log(out)
}
