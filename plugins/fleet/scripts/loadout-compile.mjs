/**
 * Loadouts: compile a resolved loadout for a harness (plan §6).
 *
 * Claude Code gets one inline `--settings` value: `env`, `enabledPlugins`, `skillOverrides`, `allowedMcpServers`,
 * `disableClaudeAiConnectors`, `permissions.deny`, memory and CLAUDE.md keys; plus `--chrome`/`--no-chrome` and
 * `--mcp-config` only for portal bundles the loadout adds. It never emits `disableAllHooks`, `--bare`,
 * `--safe-mode`, `--setting-sources`, `--strict-mcp-config` or a permission mode. Nothing is written to disk.
 *
 * Claude Code's switches are on by default, so the loadout (an allowlist) compiles to an off-list against the
 * inventory: every skill, plugin and tool the loadout did not add is turned off.
 */
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { compileCodexLaunch } from './loadout-codex.mjs'
import { expandEnv, hasVar, unsetVars } from './lib/expand-env.mjs'
import { itemState, loadoutSig, matches, resolveLoadout } from './loadout-resolve.mjs'

/** Keys and flags a compiled launch must never carry: each would silence guard or widen the session. */
export const FORBIDDEN_SETTINGS = ['disableAllHooks', 'defaultMode', 'allowManagedHooksOnly', 'apiKeyHelper']
export const FORBIDDEN_FLAGS = ['--bare', '--safe-mode', '--setting-sources', '--strict-mcp-config', '--dangerously-skip-permissions', '--permission-mode']
/** Flags the launcher owns; a caller passing them would bypass the loadout. */
export const OWNED_FLAGS = ['--settings', '--mcp-config', '--chrome', '--no-chrome', '--plugin-dir', ...FORBIDDEN_FLAGS]
/** A skill that teaches a tool: switching the skill off while the tool stays on makes the tool inline it (+5.6k). */
export const PAIRS = [{ skill: 'workflow-authoring', tool: 'Workflow' }]

const home = (p) => (p.startsWith('~/') ? join(homedir(), p.slice(2)) : p)

/**
 * Where a plugin came from, by its id: `@builtin` ships inside Claude Code (no loadout switches it: the docs don't
 * confirm `enabledPlugins` reaches built-ins), `@synced` is pushed to the account from claude.ai (no install record;
 * known only from the inventory probe, switched like an installed plugin), anything else is installed.
 */
export const pluginOrigin = (id) => (id?.endsWith('@builtin') ? 'built-in' : id?.endsWith('@synced') ? 'account-synced' : 'installed')

/** True for an item the user layer set (its top level, `always`, or an account entry's): shared by every tree. */
export const fromUserLayer = (by) => by === 'user' || by === 'user always'

/** The skills the user layer adds that this tree lacks (#312): listed, never warned. */
export function userSkillsNotHere(r, inv) {
  if (!inv?.skills?.length) return []
  return r.items.skills.filter((i) => i.on && fromUserLayer(i.by) && !i.name.includes('*') && !i.name.includes(':') && !inv.skills.includes(i.name)).map((i) => i.name)
}

/** The line naming the plugins every loadout leaves on (built-ins in the inventory), or null. */
export function alwaysOnLine(inv) {
  const ids = [...new Set((inv?.plugins ?? []).map((p) => p.id).filter((id) => pluginOrigin(id) === 'built-in'))]
  return ids.length ? `always on (built-in, no loadout switches them): ${ids.join(', ')}` : null
}

/** The servers a plugin ships (`.mcp.json` or `mcpServers` in its manifest), as { name: config }. */
export function pluginServers(path) {
  if (!path) return {}
  const out = {}
  for (const file of [join(path, '.mcp.json'), join(path, '.claude-plugin', 'plugin.json')]) {
    if (!existsSync(file)) continue
    try {
      const j = JSON.parse(readFileSync(file, 'utf8'))
      const servers = file.endsWith('.mcp.json') ? (j.mcpServers ?? j) : j.mcpServers
      if (servers && typeof servers === 'object') Object.assign(out, servers)
    } catch {}
  }
  return out
}

export function allowEntry(cfg, env) {
  if (!cfg || typeof cfg !== 'object') return null
  if (cfg.url || cfg.serverUrl) {
    const url = expandEnv(cfg.url ?? cfg.serverUrl, env)
    return hasVar(url) ? null : { serverUrl: url }
  }
  if (cfg.command || cfg.serverCommand) {
    const cmd = cfg.serverCommand ?? [cfg.command, ...(cfg.args ?? [])]
    return cmd.some((c) => hasVar(String(c))) ? null : { serverCommand: cmd.map(String) }
  }
  return null
}

/** Why `allowEntry` gives null for a config: the unset variables, or the missing URL/command. */
export function blockedWhy(cfg, env) {
  if (!cfg || typeof cfg !== 'object') return 'no config'
  const parts = cfg.url || cfg.serverUrl ? [cfg.url ?? cfg.serverUrl] : cfg.command || cfg.serverCommand ? (cfg.serverCommand ?? [cfg.command, ...(cfg.args ?? [])]) : null
  if (!parts) return 'no URL or command'
  const vars = [...new Set(parts.flatMap((p) => unsetVars(expandEnv(String(p), env))))]
  return vars.length ? `unset variable${vars.length > 1 ? 's' : ''} ${vars.join(', ')} (no default)` : 'no fixed URL or command'
}

const EMPTY_INV = Object.freeze({ tools: [], skills: [], plugins: [], mcp: [], installed: [] })

/** Claude Code's tool-name form of a server name: anything outside [A-Za-z0-9_-] becomes `_`. */
export const toolForm = (name) => String(name).replace(/[^A-Za-z0-9_-]/g, '_')

const norm = (s) => String(s).toLowerCase().replace(/[^a-z0-9]/g, '')

/**
 * The inventory server a catalog `match` entry stands for, by name (the inventory has no URLs): `match.name` exactly,
 * else the catalog key or `server` compared without case or punctuation, against `claude.ai <Name>` for a connector
 * (`peloton` → `claude.ai Peloton`, `google-drive` → `claude.ai Google Drive`). Plugin servers never match.
 * @returns {string | null} the server's real name
 */
export function inventoryServer(key, entry, inv) {
  const list = (inv?.mcp ?? []).filter((m) => m.source !== 'plugin' && !String(m.name).startsWith('plugin:'))
  if (entry?.match?.name) return list.find((m) => m.name === entry.match.name)?.name ?? null
  for (const want of [key, ...[entry?.server ?? []].flat()].map(norm)) {
    const hit = list.find((m) => {
      const bare = /^claude\.ai /.test(m.name) ? m.name.slice('claude.ai '.length) : entry?.connector ? null : m.name
      return norm(m.name) === want || (bare !== null && norm(bare) === want)
    })
    if (hit) return hit.name
  }
  return null
}

/** Built-in tools Claude Code serves as the `claude-artifacts` MCP server. */
export const ARTIFACT_TOOLS = ['Artifact', 'ArtifactComments', 'ArtifactData', 'ArtifactCheck']

/**
 * The tool-name server names (`mcp__<server>__…`) of one catalog entry (doctor lists them): a `match` entry's real inventory
 * server first, else `server`, else `mcpJson` or the key (`claude_ai_<key>` for a connector).
 */
export function catalogServerNames(key, entry, inv) {
  const real = entry.match ? inventoryServer(key, entry, inv) : null
  if (real) return [toolForm(real)]
  if (entry.server !== undefined) return [entry.server].flat().map(toolForm)
  return [toolForm(entry.mcpJson ?? (entry.connector ? `claude_ai_${key}` : key))]
}

/**
 * The `enabledPlugins` a launch passes: only what it must change (#313). A `true` in `--settings` makes Claude Code
 * write a user-scope install record for that plugin, even where the folder has its own install, so a plugin this
 * folder's settings already enable gets no entry; `false` entries always stay. Without `enabledHere` (no settings
 * read, e.g. a test inventory) every entry stays. The full on/off list is the compiler's own `enabled`, not this.
 */
export function changesOnly(enabled, enabledHere) {
  if (!enabledHere || typeof enabledHere !== 'object') return { ...enabled }
  return Object.fromEntries(Object.entries(enabled).filter(([id, on]) => !(on && enabledHere[id] === true)))
}

/**
 * The repo's own `.mcp.json` servers in a resolved loadout (#394): on in every loadout (loadouts save tokens, they
 * don't limit), unless a `never` names the server (by its `.mcp.json` name or a catalog name whose `mcpJson` is it)
 * or the loadout's last word on such a name is a trim. Each: { name, on, by, catalog } (`catalog`: a catalog name
 * pointing at it, the name a `never` or trim uses).
 */
export function repoMcpState(r, mcpJson) {
  const out = []
  for (const name of Object.keys(mcpJson?.mcpServers ?? {})) {
    const catalog = Object.entries(r.catalog?.mcp ?? {}).filter(([, e]) => e?.mcpJson === name).map(([k]) => k)
    const names = [name, ...catalog]
    const nev = (r.never ?? []).find((x) => x.kind === 'mcp' && names.some((n) => matches(x.pattern, n)))
    if (nev) {
      out.push({ name, on: false, by: `never (${nev.by})`, catalog: catalog[0] ?? null })
      continue
    }
    const last = (r.ops?.mcp ?? []).findLast((o) => names.some((n) => matches(o.name, n)) && !o.name.includes('*'))
    if (last && !last.on) out.push({ name, on: false, by: `trimmed (${last.by})`, catalog: catalog[0] ?? null })
    else out.push({ name, on: true, by: last ? last.by : 'repo .mcp.json (on by default, #394)', catalog: catalog[0] ?? null })
  }
  return out
}

/**
 * @param {object} r resolved loadout (resolveLoadout)
 * @param {object} inv inventory ({ tools, skills, plugins, mcp, installed }) or null
 * @param {{ mcpJson?: object, env?: object, agentName?: string, coordinator?: string, extraSettings?: { file: string, value: object } }} opts
 * @returns {{ settings: object, args: string[], env: object, warnings: string[], errors: string[] }}
 */
export function compileClaude(r, inv, { mcpJson = null, env = process.env, agentName, coordinator, extraSettings = null } = {}) {
  const warnings = [...r.warnings]
  const errors = [...r.errors]
  inv ??= EMPTY_INV
  const settings = {}

  // env: the gate variables (#236) and the layers' selectors
  const hooksOn = r.items.hooks.filter((h) => h.on).map((h) => h.name)
  const out = { FLEET_LOADOUT: r.name, FLEET_LOADOUT_HOOKS: hooksOn.includes('*') ? '*' : hooksOn.join(',') }
  // the launch record `loadout now` reads (#383): which layer chose the loadout, what it resolved to, the launch flags
  out.FLEET_LOADOUT_BY = r.chosenBy
  out.FLEET_LOADOUT_SIG = loadoutSig(r)
  if (r.flags?.add?.length) out.FLEET_LOADOUT_ADD = r.flags.add.join(',')
  if (r.flags?.trim?.length) out.FLEET_LOADOUT_TRIM = r.flags.trim.join(',')
  if (r.role) out.FLEET_ROLE = r.role
  if (agentName) out.FLEET_AGENT_NAME = agentName
  if (coordinator) out.FLEET_COORDINATOR = coordinator
  for (const [k, v] of Object.entries(r.env)) out[k] = v.value
  settings.env = out

  // plugins: every installed and account-synced (`@synced`, from the probe) plugin on or off; built-ins left alone
  const known = new Map()
  // the install record's folder wins over the probe's: a cached probe can name a folder from before an update (#357)
  for (const p of [...(inv.installed ?? []), ...(inv.plugins ?? [])])
    if (p.id && pluginOrigin(p.id) !== 'built-in') known.set(p.id, known.get(p.id)?.path ? { ...p, path: known.get(p.id).path } : p)
  // loaded by the probe here, or installed for this tree or at user scope; an install for other folders only is not
  const probed = new Set((inv.plugins ?? []).map((p) => p.id))
  const installedHere = (id) => probed.has(id) || (inv.installed ?? []).some((p) => p.id === id && p.here !== false)
  const idOf = (name) => r.catalog.plugins[name] ?? (name.includes('@') ? name : [...known.values()].find((p) => p.name === name)?.id ?? null)
  const enabled = {}
  for (const id of known.keys()) enabled[id] = false
  const onPlugins = []
  for (const item of r.items.plugins) {
    if (item.name.includes('*')) {
      for (const p of known.values()) if (matches(item.name, p.name) && itemState(r, 'plugins', p.name).on && installedHere(p.id)) enabled[p.id] = true
      continue
    }
    const id = idOf(item.name)
    if (!id) {
      if (item.on) warnings.push(`plugin "${item.name}" is not installed and in no catalog`)
      continue
    }
    // Never switch on a plugin this folder doesn't have (#313): a `true` in --settings makes Claude Code download a
    // plugin it has not cached, and that copy can land as a user-scope install that widens the launcher.
    if (item.on && known.size && !installedHere(id)) {
      warnings.push(`plugin ${id} is not installed for this folder; left off (install it here to use it)`)
      if (known.has(id)) enabled[id] = false
      continue
    }
    enabled[id] = item.on
  }
  for (const [id, on] of Object.entries(enabled)) if (on) onPlugins.push(known.get(id) ?? { id, name: id.split('@')[0] })
  settings.enabledPlugins = changesOnly(enabled, inv.enabledHere)

  // skills: skillOverrides can't switch plugin skills; they follow their plugin unless named off (below)
  const pluginNames = new Set([...known.values()].map((p) => p.name))
  const isPluginSkill = (s) => s.includes(':') && pluginNames.has(s.split(':')[0])
  const overrides = {}
  for (const s of inv.skills ?? []) {
    if (isPluginSkill(s)) continue
    const st = itemState(r, 'skills', s)
    if (!st.on) overrides[s] = 'off'
    else if (st.mode && st.mode !== 'on') overrides[s] = st.mode
  }
  // A plugin skill a layer names off (`fleet:board=off`, #228): skillOverrides ignores plugin skills, so it is
  // denied as `Skill(<plugin>:<skill>)` and listed in FLEET_SKILLS_OFF for the session line and the plugin's own CLIs.
  const skillsOff = []
  for (const item of r.items.skills) {
    if (item.name.includes('*')) continue
    if (isPluginSkill(item.name)) {
      const st = itemState(r, 'skills', item.name)
      if (!st.on) skillsOff.push(item.name)
      else if (item.on && item.mode && item.mode !== 'on') warnings.push(`skill "${item.name}" belongs to a plugin: only =off switches one plugin skill`)
      else if (item.on) warnings.push(`skill "${item.name}" belongs to a plugin: it follows its plugin; switch the plugin`)
    } else if (item.on && inv.skills?.length && !inv.skills.includes(item.name)) {
      // the user layer names skills for every tree of an account; one this tree lacks is not a typo (#312)
      if (!fromUserLayer(item.by)) warnings.push(`skill "${item.name}" matches no skill on this path`)
    }
    else if (!inv.skills?.includes(item.name)) {
      // not in the inventory (e.g. none cached): still honour what the loadout said explicitly
      if (!item.on) overrides[item.name] = 'off'
      else if (item.mode && item.mode !== 'on') overrides[item.name] = item.mode
    }
  }

  // built-in tools: deny what the loadout did not keep
  const deny = new Set()
  const toolNames = new Set([...(inv.tools ?? []), ...r.items.tools.map((t) => t.name).filter((n) => !n.includes('*'))])
  for (const t of toolNames) if (!itemState(r, 'tools', t).on) deny.add(t)
  for (const { skill, tool } of PAIRS) {
    if (deny.has(tool)) {
      if (overrides[skill] !== undefined || inv.skills?.includes(skill)) overrides[skill] = 'off'
    } else if (overrides[skill] === 'off') {
      delete overrides[skill]
      warnings.push(`kept skill ${skill}: the ${tool} tool is on and would inline it`)
    }
  }
  settings.skillOverrides = overrides
  for (const n of r.never ?? []) if (n.kind === 'skills' && !n.pattern.includes('*') && isPluginSkill(n.pattern)) skillsOff.push(n.pattern)
  const offSkills = [...new Set(skillsOff)].filter((s) => enabled[idOf(s.split(':')[0])] !== false).sort()
  for (const s of offSkills) deny.add(`Skill(${s})`)
  if (offSkills.length) out.FLEET_SKILLS_OFF = offSkills.join(',')
  if (deny.size) settings.permissions = { deny: [...deny] }

  // MCP: an allowlist by URL or command ([] = none)
  const allow = []
  const bundles = {}
  let connector = false
  // the server names in tool names (mcp__<server>__<tool>), for doctor's per-loadout list
  const servers = new Set()
  const push = (e) => e && !allow.some((a) => JSON.stringify(a) === JSON.stringify(e)) && allow.push(e)
  for (const item of r.items.mcp) {
    if (!item.on || item.name.startsWith('plugin:')) continue
    const entry = r.catalog.mcp[item.name]
    if (!entry) {
      warnings.push(`mcp "${item.name}" is in no catalog; left out`)
      continue
    }
    if (entry.connector) connector = true
    for (const n of catalogServerNames(item.name, entry, inv)) servers.add(n)
    if (entry.match) {
      const e = allowEntry(entry.match, env)
      if (e) push(e)
      else warnings.push(`mcp "${item.name}": match has an unset variable; left out`)
    } else if (entry.mcpJson) {
      const cfg = mcpJson?.mcpServers?.[entry.mcpJson]
      const e = allowEntry(cfg, env)
      if (e) push(e)
      else warnings.push(`mcp "${item.name}": .mcp.json has no usable "${entry.mcpJson}"; left out`)
    } else if (entry.bundle) {
      if (!r.portal?.url) {
        errors.push(`mcp "${item.name}" is a portal bundle but no layer sets portal.url`)
        continue
      }
      const url = `${r.portal.url.replace(/\/$/, '')}/${entry.bundle}`
      bundles[item.name] = { type: 'http', url }
      const e = allowEntry({ url }, env)
      if (e) push(e)
      else warnings.push(`mcp "${item.name}": portal URL variable unset; the bundle is blocked`)
    }
  }
  // #394: the repo's own .mcp.json servers come with every loadout unless a never or a trim names them
  const repoMcp = repoMcpState(r, mcpJson)
  for (const m of repoMcp) {
    if (!m.on) continue
    servers.add(toolForm(m.name))
    const e = allowEntry(mcpJson.mcpServers[m.name], env)
    if (e) push(e)
    else warnings.push(`mcp "${m.name}" (.mcp.json): ${blockedWhy(mcpJson.mcpServers[m.name], env)}; left out`)
  }
  // a plugin's own servers come with it, unless trimmed by their listed name (plugin:<plugin>:<server>)
  for (const p of onPlugins) {
    if (p.path && p.path !== 'builtin' && !existsSync(p.path)) warnings.push(`plugin ${p.id}: its install folder ${p.path} is missing (mid-update?); its own MCP servers stay blocked`)
    for (const [server, cfg] of Object.entries(pluginServers(p.path))) {
      const listed = `plugin:${p.name}:${server}`
      const st = r.ops.mcp.findLast((o) => matches(o.name, listed))
      if (st && !st.on) continue
      servers.add(toolForm(`plugin_${p.name}_${server}`))
      const e = allowEntry(cfg, env)
      if (e) push(e)
      else warnings.push(`mcp ${listed}: ${blockedWhy(cfg, env)}; it stays blocked`)
    }
  }
  settings.allowedMcpServers = allow
  if (r.browser.value) servers.add('claude-in-chrome')
  // the Artifact tools reach the model as the built-in server's tools (mcp__claude-artifacts__publish, …) (#436)
  if (ARTIFACT_TOOLS.some((t) => itemState(r, 'tools', t).on)) servers.add('claude-artifacts')
  if (!connector) settings.disableClaudeAiConnectors = true

  // memory and rules
  if (r.memory.value === 'off') settings.autoMemoryEnabled = false
  else if (r.memory.value !== 'shared') settings.autoMemoryDirectory = home(r.memory.value)
  if (r.rulesExclude.length) settings.claudeMdExcludes = r.rulesExclude.map((x) => x.value)

  for (const k of FORBIDDEN_SETTINGS) if (k in settings) throw new Error(`compiler bug: emitted ${k}`)
  // a tool the loadout names and keeps on beats an extraSettings deny of that exact name (#493)
  const kept = r.items.tools.filter((t) => !t.name.includes('*') && itemState(r, 'tools', t.name).on).map((t) => t.name)
  const merged = extraSettings ? mergeExtraSettings(settings, extraSettings.value, extraSettings.file, warnings, kept) : settings
  const args = ['--settings', JSON.stringify(merged), r.browser.value ? '--chrome' : '--no-chrome']
  if (Object.keys(bundles).length) args.push('--mcp-config', JSON.stringify({ mcpServers: bundles }))
  return { settings: merged, args, env: out, warnings, errors, mcpServers: [...servers].sort(), repoMcp }
}

/**
 * An account's own settings (`loadouts.accounts[dir].extraSettings`, #292) under the loadout's: Claude Code doesn't
 * document what a second `--settings` does, so an account shim's settings go into fleet's one value instead. Keys
 * the loadout sets win; `env` and `permissions` merge one level down (`permissions.deny` lists join). Keys that
 * would silence the guard or widen the session are dropped with a warning.
 */
export function mergeExtraSettings(settings, extra, file = 'extraSettings', warnings = [], kept = []) {
  const x = { ...(extra && typeof extra === 'object' && !Array.isArray(extra) ? extra : {}) }
  for (const k of FORBIDDEN_SETTINGS)
    if (k in x) {
      delete x[k]
      warnings.push(`${file}: "${k}" dropped; a loadout launch never carries it`)
    }
  const plain = (v) => v && typeof v === 'object' && !Array.isArray(v)
  const out = { ...x, ...settings }
  if (plain(x.env)) out.env = { ...x.env, ...settings.env }
  if (plain(x.permissions) || settings.permissions) {
    const p = { ...(plain(x.permissions) ? x.permissions : {}), ...settings.permissions }
    const extraDeny = Array.isArray(x.permissions?.deny) ? x.permissions.deny : []
    const overridden = [...new Set(extraDeny.filter((d) => kept.includes(d)))]
    if (overridden.length) warnings.push(`${file}: the loadout turns on ${overridden.join(', ')}; dropped from its permissions.deny`)
    const deny = [...extraDeny.filter((d) => !kept.includes(d)), ...(settings.permissions?.deny ?? [])]
    if (deny.length) p.deny = [...new Set(deny)]
    else delete p.deny
    out.permissions = p
  }
  return out
}

/**
 * Antigravity (and any other harness): env only (plan §7). agy 1.5.19's `--settings` takes 38 keys and none switches
 * plugins, skills, MCP servers or hooks (each such key is refused as unknown); those toggles are machine-wide
 * (`agy plugin|mcp enable/disable`). So the loadout is reported, not silently ignored.
 */
export function compileEnvOnly(r, harness, opts = {}) {
  // only the env is used: Claude's plugin warnings (no inventory here) don't apply
  const { env, errors } = compileClaude(r, null, opts)
  return { settings: null, args: [], env, warnings: [...r.warnings, `loadout ${r.name}: not applied on ${harness} (plugins, skills, MCP, tools); env only`], errors }
}

/**
 * Codex: `--profile fleet-<main>` when `loadout sync codex` wrote a current file, plus `-c` overrides for add-ons,
 * tree and session patches (loadout-codex.mjs). The env is the same as on Claude Code.
 * @param {{ loaded: object, inventory: () => object, home?: string, env?: object }} opts
 */
export function compileCodex(r, { loaded, inventory, home, env = process.env, ...opts }) {
  const base = compileClaude(r, null, { ...opts, env })
  const rProfile = resolveLoadout(withoutTree(loaded), { loadout: r.main })
  let launch
  try {
    launch = compileCodexLaunch(r, rProfile, inventory(), { home, env })
  } catch (e) {
    return { settings: null, args: [], env: base.env, warnings: [...r.warnings, `${e.message}; loadout ${r.name}: not applied on codex; env only`], errors: base.errors }
  }
  const uniq = (a) => [...new Set(a)]
  return { settings: null, args: launch.args, env: base.env, warnings: uniq([...r.warnings, ...launch.warnings]), errors: uniq([...base.errors, ...launch.errors]), profile: launch.profile }
}

/** The layers a profile is compiled from: base, user, repo (no tree, no session). */
export const withoutTree = (loaded) => ({ ...loaded, layers: { ...loaded.layers, tree: {}, session: {} } })

/** The harness args a caller passed that the launcher owns. */
export function ownedFlagsIn(args) {
  return args.filter((a) => OWNED_FLAGS.some((f) => a === f || a.startsWith(`${f}=`)))
}
