#!/usr/bin/env node
/**
 * SessionStart: in a repo with a `doppler.yaml`, tell the agent in a few lines that secrets live in Doppler and
 * which skill to load; warn when the file points this folder at a prod config. Prints nothing elsewhere.
 */
import { readFileSync } from 'node:fs'
import { dirname } from 'node:path'

import { findDopplerYaml, findRepoConfig } from '../secret-guard/lib/config.mjs'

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
    `Doppler repo${scope}: secrets live in Doppler. Before adding, checking or using a secret or token, or on an auth error, load the guard:doppler skill.`,
    `- Never read, print or paste a value; run commands that need secrets under ${helper ? `\`${helper} run --\` or ` : ''}\`doppler run --\`.`,
  ]
  if (setup.config && PROD.test(setup.config)) {
    lines.push(
      `- WARNING: doppler.yaml points this folder at ${setup.config}, a prod config: a plain \`doppler run\` here reads prod secrets. Tell the person once; agents use dev configs only.`,
    )
  }
  return lines.join('\n')
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const out = context(process.env.CLAUDE_PROJECT_DIR || process.cwd())
  if (out) console.log(out)
}
