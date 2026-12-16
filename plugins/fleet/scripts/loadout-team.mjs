// Team repos (#395): the repo is the only source of truth. A teammate pulls the repo and runs one setup, once per
// machine (`loadout setup team`); `loadout doctor` flags the maintainer's user-layer items that name this repo's own
// MCP servers, skills or plugins, because teammates who pull the repo never get them.
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'

const readJson = (f) => {
  try {
    return JSON.parse(readFileSync(f, 'utf8'))
  } catch {
    return null
  }
}

const dirs = (d) => {
  try {
    return readdirSync(d).filter((n) => statSync(join(d, n)).isDirectory())
  } catch {
    return []
  }
}

/**
 * What the repo itself defines, from its root: `.mcp.json` servers, skills in `.claude/skills` and `.agents/skills`,
 * plugins enabled in the committed `.claude/settings.json` (`name@market`), and its extra marketplaces.
 */
export function repoFacts(root) {
  if (!root) return null
  const settings = readJson(join(root, '.claude', 'settings.json')) ?? {}
  const enabled = Object.entries(settings.enabledPlugins ?? {})
    .filter(([, on]) => on)
    .map(([id]) => id)
  return {
    root,
    team: readJson(join(root, 'fleet.config.json'))?.team === true,
    mcp: Object.keys(readJson(join(root, '.mcp.json'))?.mcpServers ?? {}),
    skills: [...new Set([...dirs(join(root, '.claude', 'skills')), ...dirs(join(root, '.agents', 'skills'))])],
    plugins: enabled,
    markets: settings.extraKnownMarketplaces ?? {},
  }
}

const KINDS = ['mcp', 'skills', 'plugins']

/** Every `{ kind, name, where }` a patch (`add`/`trim`, or `always.add`/`always.trim`) names. */
function named(patch, where) {
  const out = []
  for (const part of ['add', 'trim'])
    for (const kind of KINDS)
      for (const raw of patch?.[part]?.[kind] ?? []) out.push({ kind, name: String(raw).split('=')[0], where: `${where}.${part}.${kind}` })
  return out
}

/**
 * Warnings for a team repo (fleet.config.json `"team": true`): user-layer items (its `always`, top-level patches, catalog entries tied to `.mcp.json`
 * and loadouts defined in the user layer) that name this repo's own things. `loaded` is `loadLayers()`.
 */
export function teamWarnings(loaded, facts) {
  // Only a repo that says it is shared (`"team": true` in fleet.config.json); a personal repo may keep things personal.
  if (!facts?.team || !loaded?.files?.repo) return []
  const user = loaded.layers?.user ?? {}
  const items = [...named(user.always, 'user always'), ...named(user, 'user')]
  for (const [name, d] of loaded.defs ?? []) if (d.layer === 'user') items.push(...named(d.def, `user loadout ${name}`))
  const own = {
    mcp: new Set(facts.mcp),
    skills: new Set(facts.skills),
    plugins: new Set(facts.plugins.map((id) => id.split('@')[0])),
  }
  const mcpJsonOf = (name) => user.catalog?.mcp?.[name]?.mcpJson
  const out = new Set()
  for (const { kind, name, where } of items) {
    const hit = own[kind].has(name.split('@')[0]) || (kind === 'mcp' && own.mcp.has(mcpJsonOf(name)))
    if (hit) out.add(`team repo: ${where} names this repo's ${kind === 'mcp' ? 'MCP server' : kind.slice(0, -1)} "${name}"; teammates who pull the repo don't get it: move it to the repo's fleet.config.json (loadouts)`)
  }
  for (const [name, entry] of Object.entries(user.catalog?.mcp ?? {}))
    if (entry?.mcpJson && own.mcp.has(entry.mcpJson))
      out.add(`team repo: the user catalog's mcp "${name}" points at this repo's .mcp.json server "${entry.mcpJson}"; move the entry to the repo's fleet.config.json (loadouts.catalog)`)
  return [...out]
}

/** `name@market` ids enabled in the repo that this Claude account has no user-scope install of. */
export function missingRepoPlugins(facts, configDir, { skip = [] } = {}) {
  if (!facts) return []
  const installed = readJson(join(configDir, 'plugins', 'installed_plugins.json'))?.plugins ?? {}
  return facts.plugins.filter((id) => !skip.includes(id.split('@')[1]) && !(installed[id] ?? []).some((r) => r.scope === 'user'))
}

/** `claude plugin marketplace add` argument for an extraKnownMarketplaces entry, or null when it can't tell. */
export function marketSource(entry) {
  const s = entry?.source ?? entry
  if (!s) return null
  if (typeof s === 'string') return s
  if (s.source === 'github' && s.repo) return s.repo
  if ((s.source === 'git' || s.source === 'url') && s.url) return s.url
  if (s.source === 'directory' && s.path) return s.path
  return null
}

/**
 * Installs each missing repo plugin at user scope (one install serves every clone and worktree), adding its
 * marketplace first when the repo names one. `run(bin, args)` → { status, stdout, stderr }. Returns the lines to print.
 */
export function installRepoPlugins(facts, missing, { run = (b, a) => spawnSync(b, a, { encoding: 'utf8' }), env = process.env } = {}) {
  const lines = []
  const added = new Set()
  for (const id of missing) {
    const market = id.split('@')[1]
    const src = marketSource(facts.markets[market])
    if (market && src && !added.has(market)) {
      added.add(market)
      const m = run('claude', ['plugin', 'marketplace', 'add', src])
      if (m.status !== 0 && !/already/i.test(`${m.stdout}${m.stderr}`)) lines.push(`plugins: marketplace ${market} (${src}) could not be added: ${(m.stderr || m.stdout).trim().split('\n')[0]}`)
    }
    const r = run('claude', ['plugin', 'install', id, '--scope', 'user'])
    lines.push(r.status === 0 || /already/i.test(`${r.stdout}${r.stderr}`) ? `plugins: ${id} installed at user scope` : `plugins: ${id} failed: ${(r.stderr || r.stdout).trim().split('\n')[0]}`)
  }
  return lines
}

/** The repo root above `file` (its fleet.config.json). */
export const repoRootOf = (file) => (file && existsSync(file) ? dirname(file) : null)
