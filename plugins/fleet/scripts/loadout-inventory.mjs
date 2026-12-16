/**
 * Loadouts: what this path can load (inventory) and what a loadout costs (measure).
 *
 * Inventory = the init event of one free `claude -p "/context"` run (tools, skills, plugins, MCP servers; no model
 * call) plus the installed-plugins list and the plugins this folder's settings already enable (`enabledHere`). It is cached per worktree in `.fleet/cache/loadout-inventory.json`
 * (gitignored) and refreshed when the Claude Code version, the Claude config dir (`CLAUDE_CONFIG_DIR`, one per
 * account, #285) or the plugin install records (#357) change, or with `loadout inventory --refresh`.
 *
 * Measure (plan §11): composition from `/context` (free) and, with `--real`, one one-word turn on the cheapest
 * model; the number of record is that turn's input + cache-write + cache-read tokens. Rows append to
 * `.fleet/metrics/loadouts.jsonl`.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { treeRoot } from './loadout-resolve.mjs'

export const INVENTORY_FILE = join('.fleet', 'cache', 'loadout-inventory.json')
export const METRICS_FILE = join('.fleet', 'metrics', 'loadouts.jsonl')
export const REAL_PROMPT = 'Reply with the single word ok.'
export const REAL_MODEL = 'claude-haiku-5-5'
/** Variables a probe must not inherit: they would tie it to this pane or this session's loadout. */
const PROBE_UNSET = ['HERDR_PANE_ID', 'FLEET_LOADOUT', 'FLEET_LOADOUT_HOOKS', 'FLEET_LOADOUT_BY', 'FLEET_LOADOUT_SIG', 'FLEET_LOADOUT_ADD', 'FLEET_LOADOUT_TRIM', 'FLEET_AGENT_NAME', 'FLEET_COORDINATOR', 'CLAUDECODE']

/** Run the harness; injectable for tests. @returns {{ status: number, stdout: string, stderr: string }} */
export function runHarness(cmd, args, { cwd, env = process.env, timeout = 180000 } = {}) {
  const childEnv = { ...env }
  for (const k of PROBE_UNSET) delete childEnv[k]
  // #384: a probe is not a hand-started session; keep the launcher-skipped line out of its context
  childEnv.FLEET_LAUNCHER = 'off'
  const r = spawnSync(cmd, args, { cwd, env: childEnv, encoding: 'utf8', timeout, maxBuffer: 64 << 20 })
  return { status: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? (r.error ? String(r.error.message) : '') }
}

/** Parse a `--output-format stream-json --verbose` stream: the init event and the /context table. */
export function parseProbe(stdout) {
  let init = null
  let result = ''
  for (const line of stdout.split('\n')) {
    if (!line.startsWith('{')) continue
    try {
      const e = JSON.parse(line)
      if (e.type === 'system' && e.subtype === 'init' && !init) init = e
      if (e.type === 'result') result = typeof e.result === 'string' ? e.result : ''
    } catch {}
  }
  if (!init) return null
  const rows = {}
  for (const m of result.matchAll(/^\| ([A-Za-z][^|]*?) \| ([\d.]+)(k?) /gm)) rows[m[1].trim()] = Math.round(Number(m[2]) * (m[3] ? 1000 : 1))
  const total = /\*\*Tokens:\*\*\s*([\d.]+)(k?)/.exec(result)
  return {
    version: init.claude_code_version ?? null,
    tools: (init.tools ?? []).filter((t) => !t.startsWith('mcp__')),
    mcpTools: (init.tools ?? []).filter((t) => t.startsWith('mcp__')).length,
    skills: init.skills ?? [],
    plugins: (init.plugins ?? []).map((p) => ({ name: p.name, id: p.source, path: p.path })),
    mcp: (init.mcp_servers ?? []).map((s) => ({ name: s.name, source: s.source ?? null, status: s.status })),
    agents: (init.agents ?? []).length,
    contextTotal: total ? Math.round(Number(total[1]) * (total[2] ? 1000 : 1)) : null,
    rows,
  }
}

/**
 * `${CLAUDE_CONFIG_DIR:-~/.claude}/plugins/installed_plugins.json` → [{ id, name, path, here }] (the entry for this path,
 * else user scope). The config dir follows the account the shell picked (#285).
 */
export function installedPlugins({ home = homedir(), cwd = process.cwd(), configDir = process.env.CLAUDE_CONFIG_DIR } = {}) {
  let data
  try {
    data = JSON.parse(readFileSync(join(configDir || join(home, '.claude'), 'plugins', 'installed_plugins.json'), 'utf8'))
  } catch {
    return []
  }
  const root = treeRoot(cwd)
  return Object.entries(data?.plugins ?? {}).map(([id, entries]) => {
    const list = Array.isArray(entries) ? entries : []
    const mine = list.find((x) => x.projectPath && root && x.projectPath === root) ?? list.find((x) => !x.projectPath && x.scope === 'user')
    const e = mine ?? list[0] ?? {}
    // here: installed for this tree or at user scope; false when only other folders have it (#313)
    return { id, name: id.split('@')[0], path: e.installPath ?? null, here: Boolean(mine) }
  })
}

/**
 * The plugins this folder's own settings already switch, as { id: on }: Claude Code's `enabledPlugins` from the user
 * settings (`<config dir>/settings.json`), then the tree's `.claude/settings.json`, then `.claude/settings.local.json`,
 * the later winning (#313). Read only, never written; an unreadable file counts as empty.
 */
export function settingsEnabledPlugins({ home = homedir(), cwd = process.cwd(), configDir = process.env.CLAUDE_CONFIG_DIR } = {}) {
  const root = treeRoot(cwd) ?? cwd
  const out = {}
  for (const file of [join(claudeConfigDir({ home, configDir }), 'settings.json'), join(root, '.claude', 'settings.json'), join(root, '.claude', 'settings.local.json')]) {
    let ep
    try {
      ep = JSON.parse(readFileSync(file, 'utf8'))?.enabledPlugins
    } catch {
      continue
    }
    if (ep && typeof ep === 'object' && !Array.isArray(ep)) for (const [id, on] of Object.entries(ep)) if (typeof on === 'boolean') out[id] = on
  }
  return out
}

/** What is installed and enabled here, read fresh on every call (the probe part is cached). */
const local = (o) => ({ installed: installedPlugins(o), enabledHere: settingsEnabledPlugins(o) })

export function claudeVersion(run = runHarness) {
  const r = run('claude', ['--version'], { timeout: 20000 })
  return r.status === 0 ? r.stdout.trim().split(/\s+/)[0] : null
}

/** The Claude Code config dir in use: `$CLAUDE_CONFIG_DIR`, else `~/.claude`. */
export function claudeConfigDir({ home = homedir(), configDir = process.env.CLAUDE_CONFIG_DIR } = {}) {
  return configDir || join(home, '.claude')
}

/**
 * A fingerprint of the install records this path sees (#357): each plugin's id and install folder. A plugin update
 * changes the folder, so a cache probed before it no longer matches.
 */
export function installsKey(installed) {
  return (installed ?? []).map((p) => `${p.id}=${p.path ?? ''}`).sort().join('\n')
}

/** Why a cached inventory no longer fits this path, or null. A cache from before #357 has no `installs`: stale once. */
function staleWhy(cached, { version, dir, home, installs }) {
  if ((cached.configDir ?? join(home, '.claude')) !== dir) return 'another Claude config dir'
  if (version && cached.version !== version) return `Claude Code ${cached.version} → ${version}`
  if (cached.installs !== installs) return 'the plugin install records changed'
  return null
}

/**
 * The cached inventory for this worktree, probing when missing, stale (version, config dir or install records) or
 * asked. A failed probe is tried once more (a fresh install can still be settling), then throws.
 */
export function inventory({ cwd = process.cwd(), home = homedir(), refresh = false, run = runHarness, configDir = process.env.CLAUDE_CONFIG_DIR, env } = {}) {
  const dir = claudeConfigDir({ home, configDir })
  const root = treeRoot(cwd) ?? cwd
  const file = join(root, INVENTORY_FILE)
  let cached = null
  if (!refresh && existsSync(file)) {
    try {
      cached = JSON.parse(readFileSync(file, 'utf8'))
    } catch {}
  }
  const version = claudeVersion(run)
  const here = local({ home, cwd, configDir })
  const installs = installsKey(here.installed)
  // a cache from before #285 has no configDir: it was probed on the default dir
  if (cached && !staleWhy(cached, { version, dir, home, installs })) return { ...cached, ...here, cached: true }
  let r
  let probe = null
  for (let attempt = 0; attempt < 2 && !probe; attempt++) {
    // #450: the probe runs on the account the launch uses (`env`), not the shell's inherited one
    r = run('claude', ['-p', '/context', '--no-session-persistence', '--output-format', 'stream-json', '--verbose'], { cwd: root, ...(env ? { env } : {}) })
    probe = parseProbe(r.stdout)
  }
  if (!probe) throw new Error(`inventory probe failed twice (exit ${r.status}): ${r.stderr.trim().split('\n')[0] || 'no init event'}`)
  const inv = { version: probe.version ?? version, at: new Date().toISOString(), configDir: dir, installs, tools: probe.tools, skills: probe.skills, plugins: probe.plugins, mcp: probe.mcp }
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, `${JSON.stringify(inv, null, 2)}\n`)
  return { ...inv, ...here, cached: false }
}

/** The cached inventory only, or null (doctor never probes); `stale` says why when the install records moved on. */
export function cachedInventory({ cwd = process.cwd(), home = homedir(), configDir = process.env.CLAUDE_CONFIG_DIR } = {}) {
  const file = join(treeRoot(cwd) ?? cwd, INVENTORY_FILE)
  try {
    const inv = JSON.parse(readFileSync(file, 'utf8'))
    // probed on another account's config dir: not this one's inventory
    if ((inv.configDir ?? join(home, '.claude')) !== claudeConfigDir({ home, configDir })) return null
    const here = local({ home, cwd, configDir })
    // installed or updated since the probe (#357): still usable for names, but its plugin paths may be old
    const stale = inv.installs === installsKey(here.installed) ? null : 'the plugin install records changed since the probe'
    return { ...inv, ...here, ...(stale ? { stale } : {}) }
  } catch {
    return null
  }
}

/** One real one-word turn with these launch args. @returns {{ input, cacheWrite, cacheRead, total, cost }} */
export function realTurn(args, { cwd, model = REAL_MODEL, run = runHarness } = {}) {
  const r = run('claude', ['-p', REAL_PROMPT, '--model', model, '--no-session-persistence', '--output-format', 'json', '--max-budget-usd', '0.30', ...args], { cwd })
  let out
  try {
    out = JSON.parse(r.stdout)
  } catch {
    throw new Error(`real turn failed (exit ${r.status}): ${r.stderr.trim().split('\n')[0] ?? ''}`)
  }
  const u = out.usage ?? {}
  const input = u.input_tokens ?? 0
  const cacheWrite = u.cache_creation_input_tokens ?? 0
  const cacheRead = u.cache_read_input_tokens ?? 0
  return { input, cacheWrite, cacheRead, total: input + cacheWrite + cacheRead, cost: out.total_cost_usd ?? null }
}

/** Free composition with these launch args. */
export function compositionProbe(args, { cwd, run = runHarness } = {}) {
  const r = run('claude', ['-p', '/context', '--no-session-persistence', '--output-format', 'stream-json', '--verbose', ...args], { cwd })
  const p = parseProbe(r.stdout)
  if (!p) throw new Error(`/context probe failed (exit ${r.status}): ${r.stderr.trim().split('\n')[0] ?? ''}`)
  return p
}

export function logMetric(row, { cwd = process.cwd() } = {}) {
  const file = join(treeRoot(cwd) ?? cwd, METRICS_FILE)
  mkdirSync(dirname(file), { recursive: true })
  appendFileSync(file, `${JSON.stringify(row)}\n`)
  return file
}
