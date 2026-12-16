/**
 * Loadouts on Codex (plan §6–7, #242).
 *
 * Codex 0.177 reads a profile as `$CODEX_HOME/<name>.config.toml`, layered on the user config by `--profile <name>`
 * (a missing file is ignored silently, so the launcher checks it). A loadout compiles to one such file,
 * `fleet-<loadout>.config.toml`, holding:
 *   - `[plugins."<id>"] enabled = true|false` for every plugin in config.toml (verified both ways);
 *   - `[[skills.config]] name = "<skill>" enabled = false` for every listed skill the loadout leaves off. Unlike
 *     Claude Code this works for single plugin skills (`fleet:board`) and removes every copy of a duplicated name;
 *   - `[mcp_servers.<name>] enabled = false` for configured servers it leaves off, `url = …` for portal bundles.
 * Tree and session patches (and add-ons) go on top as `-c` overrides (works, marked deprecated by Codex): the
 * inline-table forms `plugins={…}` and `mcp_servers={…}` merge, a later `skills.config` entry wins. The dotted form
 * `plugins."x@y".enabled=false` is silently ignored, so it is never emitted.
 *
 * The profile files are written only by `loadout sync codex --write`, a command the person runs (the guard denies
 * agent writes there). `exec` uses a profile only when the file holds exactly what sync would write now;
 * otherwise it warns and passes the whole loadout as `-c` overrides.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { runHarness } from './loadout-inventory.mjs'
import { expandEnv } from './lib/expand-env.mjs'
import { itemState, matches } from './loadout-resolve.mjs'

export const PROFILE_PREFIX = 'fleet-'
export const profileName = (loadout) => `${PROFILE_PREFIX}${loadout}`
export const codexHome = (env = process.env) => env.CODEX_HOME || join(homedir(), '.codex')
export const profilePath = (home, loadout) => join(home, `${profileName(loadout)}.config.toml`)

/** Caller args the launcher owns on Codex: a profile, or a `-c` that switches what the loadout sets. */
const OWNED_KEYS = /^(plugins|skills|mcp_servers|hooks|features|profile)\b/
export function ownedCodexFlags(args) {
  const out = []
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === '--profile' || a === '-p' || a.startsWith('--profile=')) out.push(a)
    else if (a === '-c' || a === '--config') {
      if (OWNED_KEYS.test(args[i + 1] ?? '')) out.push(`${a} ${args[i + 1]}`)
      i++
    } else if (a.startsWith('--config=') && OWNED_KEYS.test(a.slice(9))) out.push(a)
  }
  return out
}

// ---------- inventory ----------

/** The `[plugins."id"]` tables of a config.toml (enabled defaults to true). Only what we need from TOML. */
export function parseCodexPlugins(text) {
  const out = []
  let cur = null
  for (const line of text.split('\n')) {
    const h = line.match(/^\s*\[([^\]]+)\]\s*$/)
    if (h) {
      const m = h[1].match(/^plugins\."([^"]+)"$/)
      cur = m ? { id: m[1], name: m[1].split('@')[0], enabled: true } : null
      if (cur) out.push(cur)
      continue
    }
    const e = cur && line.match(/^\s*enabled\s*=\s*(true|false)\s*$/)
    if (e) cur.enabled = e[1] === 'true'
  }
  return out
}

/** Skill names from `codex debug prompt-input` (the model-visible listing: `- name: description (file: …)`). */
export function parseCodexSkills(stdout) {
  let text = stdout
  try {
    text = JSON.stringify(JSON.parse(stdout))
  } catch {}
  const names = []
  for (const m of text.matchAll(/(?:^|\\n|\n)- ([\w][\w:.-]*): [^\n]*?\(file: /g)) if (!names.includes(m[1])) names.push(m[1])
  return names
}

/** `codex mcp list --json` → [{ name, enabled, url?, command? }]; env and headers are never kept. */
export function parseCodexMcp(stdout) {
  try {
    return JSON.parse(stdout).map((s) => ({
      name: s.name,
      enabled: s.enabled !== false,
      ...(s.transport?.url ? { url: s.transport.url } : {}),
      ...(s.transport?.command ? { command: [s.transport.command, ...(s.transport.args ?? [])] } : {}),
    }))
  } catch {
    return []
  }
}

/**
 * What Codex can load on this path. Free: no model call (prompt-input renders the prompt locally, ~0.3s).
 * The probe runs without this session's profile, so the listing is the unswitched one.
 */
export function codexInventory({ cwd = process.cwd(), home = codexHome(), run = runHarness, env = process.env } = {}) {
  const penv = { ...env, CODEX_HOME: home }
  const ver = run('codex', ['--version'], { cwd, env: penv, timeout: 30000 })
  if (ver.status !== 0) throw new Error('codex is not installed or not on PATH')
  const pi = run('codex', ['debug', 'prompt-input'], { cwd, env: penv, timeout: 60000 })
  if (pi.status !== 0) throw new Error(`codex debug prompt-input failed: ${(pi.stderr || '').trim().slice(0, 200)}`)
  const mcp = run('codex', ['mcp', 'list', '--json'], { cwd, env: penv, timeout: 60000 })
  const cfg = join(home, 'config.toml')
  return {
    version: (ver.stdout.match(/\d+\.\d+\.\d+/) ?? ['?'])[0],
    plugins: existsSync(cfg) ? parseCodexPlugins(readFileSync(cfg, 'utf8')) : [],
    skills: parseCodexSkills(pi.stdout || pi.stderr),
    mcp: mcp.status === 0 ? parseCodexMcp(mcp.stdout) : [],
    configured: existsSync(cfg) ? configuredServers(readFileSync(cfg, 'utf8')) : null,
  }
}

/**
 * MCP servers config.toml itself defines (`[mcp_servers.<name>]`). Codex also lists servers its plugins bring (such
 * as codex_app); an override for one of those defines a server with no transport and Codex refuses to start, so a
 * loadout only switches configured servers; a plugin's servers follow the plugin.
 */
export function configuredServers(toml) {
  const out = new Set()
  for (const m of String(toml).matchAll(/^\s*\[mcp_servers\.("(?:[^"\\]|\\.)*"|[A-Za-z0-9_-]+)\]\s*$/gm)) out.add(m[1].startsWith('"') ? JSON.parse(m[1]) : m[1])
  return [...out]
}

// ---------- compile ----------


/** Does a catalog entry name this Codex server? */
function entryMatches(key, entry, server, env) {
  if (!entry || typeof entry !== 'object') return false
  if (entry.codex === server.name || entry.mcpJson === server.name || key === server.name) return true
  const m = entry.match ?? {}
  if (m.name === server.name) return true
  if (m.serverUrl && server.url) return matches(expandEnv(m.serverUrl, env), server.url)
  if (m.serverCommand && server.command) return JSON.stringify(m.serverCommand) === JSON.stringify(server.command)
  return false
}

/**
 * The Codex state of a resolved loadout against an inventory.
 * @returns {{ plugins: Record<string, boolean>, skills: Record<string, boolean>, mcp: Record<string, object>, warnings: string[], errors: string[] }}
 */
export function codexState(r, inv, { env = process.env } = {}) {
  const warnings = []
  const errors = [...r.errors]
  const plugins = {}
  const known = new Map(inv.plugins.map((p) => [p.id, p]))
  const idOf = (name) => r.catalog.plugins[name] ?? (name.includes('@') ? name : inv.plugins.find((p) => p.name === name)?.id ?? null)
  for (const p of inv.plugins) plugins[p.id] = false
  for (const item of r.items.plugins) {
    if (item.name.includes('*')) {
      for (const p of inv.plugins) if (matches(item.name, p.name) && itemState(r, 'plugins', p.name).on) plugins[p.id] = true
      continue
    }
    const id = idOf(item.name)
    if (!id || !known.has(id)) {
      if (item.on) warnings.push(`plugin "${item.name}" is not in Codex's config.toml; install it for Codex`)
      continue
    }
    plugins[id] = item.on
  }
  const pluginOn = new Map(inv.plugins.map((p) => [p.name, plugins[p.id]]))

  // skills: a plugin's skills follow the plugin unless a layer names the skill; every other skill must be added
  const skills = {}
  for (const s of inv.skills) {
    const owner = s.includes(':') ? s.split(':')[0] : null
    const st = itemState(r, 'skills', s)
    skills[s] = owner && pluginOn.has(owner) && st.by === 'not added' ? pluginOn.get(owner) : st.on
  }
  for (const item of r.items.skills)
    if (!item.name.includes('*') && item.on && inv.skills.length && !inv.skills.includes(item.name)) warnings.push(`skill "${item.name}" matches no Codex skill on this path`)

  // MCP: configured servers on only when an added catalog entry names them; portal bundles added by URL
  const mcp = {}
  const onItems = r.items.mcp.filter((i) => i.on && !i.name.startsWith('plugin:'))
  const switchable = inv.configured ? inv.mcp.filter((s) => inv.configured.includes(s.name)) : inv.mcp
  for (const s of switchable) mcp[s.name] = { enabled: onItems.some((i) => entryMatches(i.name, r.catalog.mcp[i.name], s, env)) }
  for (const i of onItems) {
    const entry = r.catalog.mcp[i.name]
    if (!entry) warnings.push(`mcp "${i.name}" is in no catalog; left out`)
    else if (entry.bundle) {
      if (!r.portal?.url) errors.push(`mcp "${i.name}" is a portal bundle but no layer sets portal.url`)
      else mcp[i.name] = { enabled: true, url: `${expandEnv(r.portal.url, env).replace(/\/$/, '')}/${entry.bundle}` }
    } else if (!inv.mcp.some((s) => entryMatches(i.name, entry, s, env))) warnings.push(`mcp "${i.name}" matches no Codex server (add a "codex": "<server>" name to its catalog entry)`)
  }
  return { plugins, skills, mcp, warnings, errors }
}

const tomlKey = (k) => (/^[A-Za-z0-9_-]+$/.test(k) ? k : JSON.stringify(k))
const sortedKeys = (o) => Object.keys(o).sort()

/** The profile file for a state: deterministic, so `exec` can compare it byte for byte. */
export function profileToml(loadout, state) {
  const lines = [
    `# fleet loadout "${loadout}" for Codex: written by \`loadout sync codex\`; change the loadout, not this file.`,
    `# Start with: codex --profile ${profileName(loadout)} (or: loadout exec ${loadout} -- codex)`,
  ]
  for (const id of sortedKeys(state.plugins)) lines.push('', `[plugins.${JSON.stringify(id)}]`, `enabled = ${state.plugins[id]}`)
  for (const s of sortedKeys(state.skills)) if (!state.skills[s]) lines.push('', '[[skills.config]]', `name = ${JSON.stringify(s)}`, 'enabled = false')
  for (const n of sortedKeys(state.mcp)) {
    const m = state.mcp[n]
    lines.push('', `[mcp_servers.${tomlKey(n)}]`)
    if (m.url) lines.push(`url = ${JSON.stringify(m.url)}`)
    lines.push(`enabled = ${m.enabled}`)
  }
  return `${lines.join('\n')}\n`
}

/** `-c` overrides that move Codex from `from` (a profile's state, or null = the user config) to `to`. */
export function overrideArgs(to, from = null) {
  const diff = (kind, eq) => sortedKeys(to[kind]).filter((k) => !from || !(k in from[kind]) || !eq(to[kind][k], from[kind][k]))
  const args = []
  const plugins = diff('plugins', (a, b) => a === b)
  if (plugins.length) args.push('-c', `plugins={${plugins.map((id) => `${JSON.stringify(id)}={enabled=${to.plugins[id]}}`).join(',')}}`)
  // without a profile, only the skills to switch off; on a profile, every skill whose state changed
  const skills = diff('skills', (a, b) => a === b).filter((s) => from || !to.skills[s])
  if (skills.length) args.push('-c', `skills.config=[${skills.map((s) => `{name=${JSON.stringify(s)},enabled=${to.skills[s]}}`).join(',')}]`)
  const mcp = diff('mcp', (a, b) => JSON.stringify(a) === JSON.stringify(b))
  if (mcp.length)
    args.push('-c', `mcp_servers={${mcp.map((n) => `${tomlKey(n)}={${to.mcp[n].url ? `url=${JSON.stringify(to.mcp[n].url)},` : ''}enabled=${to.mcp[n].enabled}}`).join(',')}}`)
  return args
}

/**
 * Compile for `exec`: the profile of the main loadout when its file is current, plus `-c` for add-ons, tree and
 * session patches; else the whole loadout as `-c` overrides, with a warning.
 * @param {object} r the session's resolved loadout
 * @param {object} rProfile the main loadout resolved without tree and session layers (what sync writes)
 */
export function compileCodexLaunch(r, rProfile, inv, { home = codexHome(), env = process.env, read = readFileSync } = {}) {
  const full = codexState(r, inv, { env })
  const prof = codexState(rProfile, inv, { env })
  const file = profilePath(home, rProfile.name)
  let onDisk = null
  try {
    onDisk = read(file, 'utf8')
  } catch {}
  const warnings = [...full.warnings]
  if (onDisk !== null && onDisk === profileToml(rProfile.name, prof))
    return { args: ['--profile', profileName(rProfile.name), ...overrideArgs(full, prof)], warnings, errors: full.errors, profile: file }
  warnings.push(`Codex profile ${profileName(rProfile.name)} is ${onDisk === null ? 'missing' : 'out of date'}: run \`loadout sync codex\` (the person writes it); using -c overrides for now`)
  return { args: overrideArgs(full), warnings, errors: full.errors, profile: null }
}

/** Every fleet profile file in a Codex home (for sync to name orphans). */
export function existingProfiles(home) {
  try {
    return readdirSync(home)
      .filter((f) => f.startsWith(PROFILE_PREFIX) && f.endsWith('.config.toml'))
      .map((f) => f.slice(PROFILE_PREFIX.length, -'.config.toml'.length))
  } catch {
    return []
  }
}
