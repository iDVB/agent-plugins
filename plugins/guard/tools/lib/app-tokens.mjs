/**
 * Optional step of `secret login`: which app Doppler configs a local checkout needs read-only tokens for.
 * On only when the repo's fleet.config.json has `doppler.appTokens`:
 *
 *   "appTokens": {
 *     "specFiles": ["pulumi.env.json"],      deploy spec files to scan (any depth, node_modules and dot dirs skipped)
 *     "skipSpecsUsing": "^dev-platform"      optional: ignore a whole spec when any source uses a config matching this
 *   }
 *
 * A spec file is JSON with `sources: [{ project, config?, configByStage?: { <flag>: config }, configByLane?: { dev },
 * tokenEnv? }]`. For each source (never the repo's own `doppler.project`, never a prod/platform config) the token
 * is stored as `<tokenEnv or DOPPLER_TOKEN_<PROJECT>>_<CONFIG>` in the repo's dev config.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

import { dopplerSettings, forbiddenConfig, repoSettings } from './env.mjs'

/** @param {string} root @param {{ specFiles?: string[], skipSpecsUsing?: string }} options */
export function appConfigs(root, options = {}, settings = repoSettings(root)) {
  const files = new Set(Array.isArray(options.specFiles) ? options.specFiles.filter((f) => typeof f === 'string' && f) : [])
  if (files.size === 0) return []
  const skip = typeof options.skipSpecsUsing === 'string' && options.skipSpecsUsing ? new RegExp(options.skipSpecsUsing, 'i') : null
  const own = dopplerSettings(settings).project
  const forbidden = forbiddenConfig(settings)
  const out = new Map()
  const walk = (dir, depth) => {
    if (depth > 6) return
    let entries = []
    try {
      entries = readdirSync(dir)
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry === 'node_modules' || entry.startsWith('.')) continue
      const path = join(dir, entry)
      let st
      try {
        st = statSync(path)
      } catch {
        continue
      }
      if (st.isDirectory()) walk(path, depth + 1)
      else if (files.has(entry)) {
        try {
          const sources = JSON.parse(readFileSync(path, 'utf8')).sources ?? []
          const configsOf = (source) => {
            const byStage = Object.entries(source.configByStage ?? {})
              .filter(([flag]) => !/^(?:prod|main|production)$/i.test(flag))
              .map(([, c]) => c)
            return [...byStage, source.configByLane?.dev, source.config].filter((c) => typeof c === 'string' && c)
          }
          if (skip && sources.some((s) => configsOf(s).some((c) => skip.test(c)))) continue
          for (const source of sources) {
            if (typeof source.project !== 'string' || source.project === own) continue
            for (const config of new Set(configsOf(source))) {
              if (forbidden.test(config)) continue
              const base = source.tokenEnv || `DOPPLER_TOKEN_${source.project.toUpperCase().replace(/-/g, '_')}`
              out.set(`${source.project}/${config}`, { project: source.project, config, name: `${base}_${config.toUpperCase().replace(/-/g, '_')}` })
            }
          }
        } catch {
          // a malformed spec is the deploy tool's error to report
        }
      }
    }
  }
  walk(root, 0)
  return [...out.values()]
}
