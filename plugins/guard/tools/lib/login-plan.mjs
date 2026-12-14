/**
 * What `secret login` installs in a checkout, worked out from fleet.config.json `doppler` before any Doppler call:
 *
 *   folder   READ-ONLY token at the checkout's own scope: `doppler.project`/`devConfig`, else a `doppler.projects`
 *            pair whose `path` is "." (the repo root). None when the repo has no repo-wide dev config.
 *   reads    READ-ONLY token per other config, each at its own scope: a `doppler.projects` pair with a `path` at
 *            that folder (plain `doppler run` there reads it), else at `<git dir>/secret-read/<project>/<config>`
 *            (`secret` passes `--scope`). In a repo with no folder token, the deploy specs' configs
 *            (`doppler.appTokens`) land here too (`fromSpec`), since there is no dev config to store app tokens in.
 *   stored   app tokens stored as secrets in the folder's dev config (`doppler.appTokens` with `doppler.project`).
 *   writes   READ/WRITE token per dev config (folder, reads, stored), at `<git dir>/secret-write/<project>/<config>`.
 *   refused  `doppler.projects` pairs that name a prod/platform config: `secret login` stops on them.
 */
import { join } from 'node:path'

import { appConfigs } from './app-tokens.mjs'
import { readScope, writeScope } from './doppler-session.mjs'
import { forbiddenConfig } from './env.mjs'

const key = (t) => `${t.project}/${t.config}`

/**
 * @param {string} root the checkout root
 * @param {ReturnType<typeof import('./env.mjs').dopplerSettings>} d
 * @param {object} settings the parsed fleet.config.json
 * @param {{ gitDir?: string, apps?: { project: string, config: string, name: string }[] }} [opts]
 */
export function loginPlan(root, d, settings, { gitDir, apps } = {}) {
  const forbidden = forbiddenConfig(settings)
  const pairs = d.projects ?? []
  const refused = pairs.filter((p) => forbidden.test(p.config))
  const allowed = pairs.filter((p) => !forbidden.test(p.config))
  const atRoot = allowed.find((p) => p.path === '.')
  const folder = d.project ? { project: d.project, config: d.devConfig } : atRoot ? { project: atRoot.project, config: atRoot.config } : null
  const specApps = apps ?? (d.appTokens ? appConfigs(root, d.appTokens, settings) : [])
  const hub = Boolean(d.project)
  const stored = hub ? specApps.filter((a) => key(a) !== key(folder)) : []

  const seen = new Set(folder ? [key(folder)] : [])
  const reads = []
  const add = (t, scope, fromSpec) => {
    if (seen.has(key(t)) || !scope) return
    seen.add(key(t))
    reads.push({ project: t.project, config: t.config, path: t.path ?? null, scope, fromSpec })
  }
  for (const p of allowed) add(p, p.path && p.path !== '.' ? join(root, p.path) : readScope(p.project, p.config, gitDir), false)
  if (!hub) for (const a of specApps) add(a, readScope(a.project, a.config, gitDir), true)

  const writes = []
  const wseen = new Set()
  for (const t of [...(folder ? [folder] : []), ...reads, ...stored]) {
    if (wseen.has(key(t))) continue
    wseen.add(key(t))
    const scope = writeScope(t.project, t.config, gitDir)
    if (scope) writes.push({ project: t.project, config: t.config, scope })
  }
  return { folder, reads, stored, writes, refused }
}

/**
 * Default project/config for `secret` when neither a flag nor the env names one: `doppler.project`/`devConfig`;
 * else the `doppler.projects` pair whose `path` holds `cwd` (deepest wins); else the only pair. Null when none.
 */
export function defaultPair(d, root, cwd = process.cwd()) {
  if (d.project) return { project: d.project, config: d.devConfig }
  const pairs = d.projects ?? []
  if (root) {
    const inside = pairs
      .filter((p) => p.path)
      .map((p) => ({ p, dir: p.path === '.' ? root : join(root, p.path) }))
      .filter(({ dir }) => cwd === dir || cwd.startsWith(`${dir}/`))
      .sort((a, b) => b.dir.length - a.dir.length)
    if (inside.length > 0) return { project: inside[0].p.project, config: inside[0].p.config }
  }
  return pairs.length === 1 ? { project: pairs[0].project, config: pairs[0].config } : null
}

/**
 * Extra args that point a read of project/config at its own read token (a `doppler.projects` path scope or the
 * git-dir read scope), when one is installed; `[]` otherwise (the folder's token decides).
 * @param {Set<string>} scoped scopes that hold a token (doppler-session.mjs scopesWithTokens)
 */
export function readArgs(project, config, d, root, scoped, gitDir) {
  if (!project || !config) return []
  if (d.project && project === d.project && config === d.devConfig) return []
  const pair = (d.projects ?? []).find((p) => p.project === project && p.config === config)
  const candidates = [pair?.path && pair.path !== '.' && root ? join(root, pair.path) : null, readScope(project, config, gitDir)]
  const scope = candidates.find((s) => s && scoped.has(s))
  return scope ? ['--scope', scope] : []
}
