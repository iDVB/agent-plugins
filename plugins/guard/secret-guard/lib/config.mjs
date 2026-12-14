/**
 * Guard configuration. The plugin ships no names of its own; everything specific to a repo or a
 * person comes from config, and config only ever ADDS protection:
 *
 *   floor   `defaults.json` next to the guard, if present (a vendoring plugin pins its own rules there)
 *   layer   `fleet.config.json` at or above the project dir, else `~/.config/fleet/config.json`
 *
 * Lists are unioned, so neither layer can remove what the floor turns on. Zones (`zones.<name>: { paths, mcp }`,
 * #258) are read from the repo config AND the user config (a zone only adds protection), unioned by name; relative paths
 * are relative to the file that names them. One list grants instead of protects:
 * `guard.pluginMarketplaces`, the marketplaces whose plugins agents may install, update and uninstall (#259); it is
 * empty unless a layer names one, and agents can't write any layer. A config file that exists
 * but can't be read turns every vendor pack on (fail closed). Agents can't write either file
 * (`isGuardConfigPath` in agent-guard.mjs).
 */
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const CONFIG_FILE = 'fleet.config.json'
export const PACKS = ['doppler', 'cloudflare', 'pulumi', 'aws']
const DEFAULTS_FILE = join(dirname(fileURLToPath(import.meta.url)), '..', 'defaults.json')

/** Keys under `guard` whose values are lists of strings. */
const LISTS = [
  'secretCommands', 'githubWrappers', 'credAuditCommands', 'agentOnlyDopplerProjects', 'credentialDirs',
  'tmpCredentialDirPrefixes', 'ciOnlyEnv', 'repoModeEnv', 'browserGuardEnv', 'allowSubagentsEnv', 'protectedBranches', 'gateApplyScripts',
  // the one allowlist: plugin marketplaces agents may install, update and uninstall from (#259); empty = none
  'pluginMarketplaces',
]
/** Keys under `prod`. */
const PROD_LISTS = ['cloudflareAccountIds', 'pulumiBackends', 'pulumiOrgs', 'awsProfiles', 'awsAccountIds']
/** Keys under `dev`: the dev lane agents may use (the cloudflare MCP guard and cred-audit read them). */
const DEV_LISTS = ['cloudflareAccountIds', 'pulumiBackends']

/** The guard's own tools (bin/secret, bin/agent-gh, bin/cred-audit), always known to it. */
export const BUILTIN = {
  guard: {
    secretCommands: ['secret'],
    githubWrappers: ['agent-gh'],
    credAuditCommands: ['cred-audit'],
    credentialDirs: ['.config/agent-gh'],
    tmpCredentialDirPrefixes: ['agent-gh-'],
  },
}

/** What `github.agentApp` implies: its Doppler project is agent-only, its scope dir a credential store. */
function agentAppLayer(config) {
  const app = config?.github?.agentApp
  if (!app || typeof app !== 'object') return {}
  const project = typeof app.doppler?.project === 'string' ? [app.doppler.project] : []
  const dir = typeof app.scopeDir === 'string' && app.scopeDir.startsWith('~/') ? [app.scopeDir.slice(2).replace(/\/+$/, '')] : []
  return { guard: { agentOnlyDopplerProjects: project, credentialDirs: dir } }
}

const strings = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x) : [])
const union = (...lists) => [...new Set(lists.flatMap(strings))]

/** `name` at or above `start`, or null. */
export function findUp(start, name) {
  let dir = start ? resolve(start) : null
  for (let i = 0; dir && i < 40; i++) {
    const file = join(dir, name)
    if (existsSync(file)) return file
    const up = dirname(dir)
    if (up === dir) break
    dir = up
  }
  return null
}

/** `fleet.config.json` at or above `start`, or null. */
export const findRepoConfig = (start) => findUp(start, CONFIG_FILE)

/**
 * The repo's `doppler.yaml` (what `doppler setup` writes and the Doppler CLI reads), or null. Its presence is
 * the sign a repo keeps its secrets in Doppler: the doppler pack turns on and the doppler skill applies.
 */
export const findDopplerYaml = (start) => findUp(start, 'doppler.yaml')

/**
 * `zones` of one config file, as { name: { paths: [absolute paths, `*` allowed in a segment], mcp: [server names] } }.
 * A trailing `/**` is dropped (everything under a zone path is in the zone); `~/` is the home folder.
 */
export function zonesOf(config, dir, home = homedir()) {
  const out = {}
  const zones = config?.zones
  if (!zones || typeof zones !== 'object' || Array.isArray(zones)) return out
  for (const [name, z] of Object.entries(zones)) {
    if (!/^[\w-]+$/.test(name) || !z || typeof z !== 'object') continue
    const paths = strings(z.paths).map((p) => {
      const bare = p.replace(/\/\*\*$/, '').replace(/\/+$/, '') || '/'
      return bare === '~' || bare.startsWith('~/') ? join(home, bare.slice(1)) : resolve(dir ?? home, bare)
    })
    out[name] = { paths, mcp: strings(z.mcp) }
  }
  return out
}

/** Zones of several layers, unioned by name. */
export function mergeZones(...layers) {
  const out = {}
  for (const zones of layers)
    for (const [name, z] of Object.entries(zones ?? {})) {
      const into = (out[name] ??= { paths: [], mcp: [] })
      into.paths = union(into.paths, z.paths)
      into.mcp = union(into.mcp, z.mcp)
    }
  return out
}

/** Parsed object, `null` when there is no file, `undefined` when it exists but is unreadable. */
function read(file) {
  if (!file || !existsSync(file)) return null
  try {
    const value = JSON.parse(readFileSync(file, 'utf8'))
    return value && typeof value === 'object' && !Array.isArray(value) ? value : undefined
  } catch {
    return undefined
  }
}

/** The merged guard config. `layers` are raw config objects (or undefined for "unreadable"). */
export function mergeConfig(...layers) {
  const broken = layers.some((x) => x === undefined)
  const good = layers.filter(Boolean)
  const out = {
    ownerName: good.map((c) => c.ownerName).findLast((x) => typeof x === 'string' && x) ?? null,
    packs: broken ? [...PACKS] : union(...good.map((c) => c.packs)),
    pulumiBackendRequired: broken || good.some((c) => c.guard?.pulumiBackendRequired === true),
    prod: {},
    dev: {},
  }
  for (const key of LISTS) out[key] = union(...good.map((c) => c.guard?.[key]))
  for (const key of PROD_LISTS) out.prod[key] = union(...good.map((c) => c.prod?.[key]))
  for (const key of DEV_LISTS) out.dev[key] = union(...good.map((c) => c.dev?.[key]))
  return out
}

/** Floor plus the repo's config (else the user's), plus the doppler pack when the repo has a `doppler.yaml`. */
export function loadConfig({ start = process.env.CLAUDE_PROJECT_DIR || process.cwd(), home = homedir(), defaultsFile = DEFAULTS_FILE } = {}) {
  const floor = read(defaultsFile)
  const repoFile = findRepoConfig(start)
  const repo = read(repoFile)
  const userFile = join(home, '.config', 'fleet', 'config.json')
  const user = read(userFile)
  const layer = repo === null ? user : repo
  const detected = findDopplerYaml(start) ? { packs: ['doppler'] } : {}
  const merged = mergeConfig(BUILTIN, floor === null ? {} : floor, layer === null ? {} : layer, agentAppLayer(layer), detected)
  merged.zones = mergeZones(zonesOf(floor, dirname(defaultsFile), home), zonesOf(repo, repoFile && dirname(repoFile), home), zonesOf(user, home, home))
  return merged
}

export const CONFIG = loadConfig()
