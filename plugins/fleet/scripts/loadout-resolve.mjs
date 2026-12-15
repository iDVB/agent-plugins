/**
 * Loadouts: resolve the layers into one loadout. Harness-neutral and read-only; nothing here writes a file.
 *
 * Layers, farthest first: base (this plugin's `loadouts/base.json`) → user (`~/.config/fleet/config.json` →
 * `loadouts`, plus `~/.config/fleet/loadouts/<name>.json`; per Claude account, see pickAccount) → repo (`fleet.config.json` → `loadouts`) → tree
 * (`.fleet/loadout.json` at the worktree root) → session (launch flags). One rule: the nearest layer wins, item
 * by item. A `never` (user or repo) can't be added back; the base's `floor` can't be trimmed.
 *
 * Patches apply in this order: base → user `always` → the loadout (its `extends` chain, itself, then each
 * `+add-on`) → user, repo, tree and session `add`/`trim`. For any item the last patch that mentions it wins.
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { findRepoConfig } from './lib/config.mjs'

export const KINDS = ['plugins', 'skills', 'mcp', 'hooks', 'tools']
export const LAYERS = ['base', 'user', 'repo', 'tree', 'session']
export const FLEET_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
export const TREE_FILE = join('.fleet', 'loadout.json')
const NAME = /^[a-z][a-z0-9-]*$/
const SKILL_MODES = ['on', 'off', 'name-only', 'user-invocable-only']
const MEMORY_OFF = ['off', 'shared']
/** Env names a loadout may never carry: selectors only, never secrets. */
export const SECRET_ENV = /(?:^|_)(?:TOKEN|KEY|SECRET|PASSWORD|PASS|PASSWD|CREDENTIALS?|COOKIE|AUTH)S?$/i
const LAYER_KEYS = {
  base: ['describe', 'add', 'trim', 'floor', 'browser', 'memory', 'env', 'roles', 'catalog', 'budgets', 'rules'],
  user: ['use', 'roles', 'always', 'add', 'trim', 'never', 'catalog', 'define', 'portal', 'browser', 'memory', 'env', 'rules'],
  repo: ['use', 'roles', 'add', 'trim', 'never', 'catalog', 'define', 'portal', 'browser', 'memory', 'env', 'rules'],
  tree: ['use', 'add', 'trim', 'browser', 'memory', 'env', 'rules'],
}
const DEF_KEYS = ['describe', 'when', 'cost', 'extends', 'add', 'trim', 'browser', 'memory', 'env', 'spawn', 'zones', 'asks', 'rules']

// ---------- reading ----------

function readJson(file, errors) {
  try {
    const v = JSON.parse(readFileSync(file, 'utf8'))
    if (v && typeof v === 'object' && !Array.isArray(v)) return v
    errors.push(`${file}: not a JSON object`)
  } catch (e) {
    errors.push(`${file}: ${e.code === 'ENOENT' ? 'missing' : e.message}`)
  }
  return null
}

/** The worktree (or repo) root at or above `start`: the nearest folder holding `.git`. */
export function treeRoot(start) {
  let dir = resolve(start)
  for (let i = 0; i < 40; i++) {
    if (existsSync(join(dir, '.git'))) return dir
    const up = dirname(dir)
    if (up === dir) return null
    dir = up
  }
  return null
}

/**
 * Read every layer from disk. Missing files are fine (an empty layer); unreadable ones are errors.
 * @returns {{ layers: object, defs: Map<string, {def: object, layer: string, file: string}>, files: object, errors: string[], zoneNames: Set<string> }}
 */
export function loadLayers({ cwd = process.cwd(), home = homedir(), fleetRoot = FLEET_ROOT, env = process.env, configDir = env.CLAUDE_CONFIG_DIR } = {}) {
  const errors = []
  const files = {}
  const layers = { base: {}, user: {}, repo: {}, tree: {}, session: {} }
  const defs = new Map()
  // zone names the guard knows (top-level `zones` in the user and repo config, #258), for doctor
  const zoneNames = new Set()
  const define = (name, def, layer, file) => {
    if (!NAME.test(name)) return errors.push(`${file}: loadout name "${name}" must be kebab-case`)
    if (name === 'base') return errors.push(`${file}: "base" is reserved for the base layer`)
    defs.set(name, { def: def ?? {}, layer, file })
  }

  const loadoutsDir = join(fleetRoot, 'loadouts')
  files.base = join(loadoutsDir, 'base.json')
  layers.base = readJson(files.base, errors) ?? {}
  if (existsSync(loadoutsDir))
    for (const f of readdirSync(loadoutsDir).sort())
      if (f.endsWith('.json') && f !== 'base.json') {
        const def = readJson(join(loadoutsDir, f), errors)
        if (def) define(basename(f, '.json'), def, 'plugin', join(loadoutsDir, f))
      }

  // The user layer is chosen per Claude account, keyed by its config dir (#292).
  const userFile = join(home, '.config', 'fleet', 'config.json')
  const userCfg = existsSync(userFile) ? readJson(userFile, errors) : null
  for (const z of Object.keys(obj(userCfg?.zones))) zoneNames.add(z)
  const account = pickAccount(obj(userCfg?.loadouts), { home, configDir, errors, file: userFile })
  layers.user = account.layer
  if (userCfg && account.source !== 'none') files.user = userFile
  for (const [name, def] of Object.entries(obj(layers.user.define))) define(name, def, 'user', userFile)
  const userDir = account.dir
  if (userDir && existsSync(userDir) && statSync(userDir).isDirectory())
    for (const f of readdirSync(userDir).sort())
      if (f.endsWith('.json')) {
        const def = readJson(join(userDir, f), errors)
        if (def) define(basename(f, '.json'), def, 'user', join(userDir, f))
      }

  const repoFile = findRepoConfig(cwd)
  if (repoFile) {
    files.repo = repoFile
    const cfg = readJson(repoFile, errors)
    layers.repo = obj(cfg?.loadouts)
    for (const z of Object.keys(obj(cfg?.zones))) zoneNames.add(z)
  }
  for (const [name, def] of Object.entries(obj(layers.repo.define))) define(name, def, 'repo', repoFile)

  const root = treeRoot(cwd)
  if (root && existsSync(join(root, TREE_FILE))) {
    files.tree = join(root, TREE_FILE)
    layers.tree = readJson(files.tree, errors) ?? {}
  }
  const { layer: _l, ...accountInfo } = account
  return { layers, defs, files, errors, zoneNames, account: accountInfo }
}

/** `~/x` and relative paths (against `base`) → an absolute path without a trailing slash. */
export function expandHome(p, home, base = home) {
  const s = String(p)
  if (s === '~') return resolve(home)
  if (s.startsWith('~/')) return resolve(home, s.slice(2))
  return resolve(base, s)
}

const launchOk = (v) => v === undefined || v === 'installed-here' || v === 'all'

/** Keys an `accounts` entry takes besides the user layer's own (and `launch`, #313, which the launcher reads). */
export const ACCOUNT_KEYS = ['dir', 'extraSettings']

/**
 * The user layer for this Claude account (#292). The default config dir (`~/.claude`, or no CLAUDE_CONFIG_DIR) uses
 * the top-level `loadouts` keys and `~/.config/fleet/loadouts/`; any other dir uses `loadouts.accounts["<dir>"]`
 * (its `dir`: a loadouts folder, `extraSettings`: a settings file merged into the launch), or no user layer at all.
 * @returns {{ layer: object, configDir: string, source: 'default'|'account'|'none', key: string|null, dir: string|null, extraSettings: string|null }}
 */
export function pickAccount(loadouts, { home, configDir, errors = [], file = 'user config' }) {
  const fleetDir = join(home, '.config', 'fleet')
  const defaultDir = expandHome('~/.claude', home)
  const dir = configDir ? expandHome(configDir, home, process.cwd()) : defaultDir
  // `launch` (#313) is read by the launcher itself, never a layer key
  const { accounts, launch: topLaunch, ...top } = obj(loadouts)
  if (accounts !== undefined && (!accounts || typeof accounts !== 'object' || Array.isArray(accounts))) errors.push(`${file}: loadouts.accounts must be an object keyed by Claude config dir`)
  const entries = Object.entries(obj(accounts))
  for (const [k, e] of entries) {
    if (!e || typeof e !== 'object' || Array.isArray(e)) errors.push(`${file}: loadouts.accounts["${k}"] must be an object`)
    for (const key of ACCOUNT_KEYS) if (obj(e)[key] !== undefined && (typeof e[key] !== 'string' || !e[key])) errors.push(`${file}: loadouts.accounts["${k}"].${key}: a path`)
    if (!launchOk(obj(e).launch)) errors.push(`${file}: loadouts.accounts["${k}"].launch: "installed-here" or "all"`)
  }
  if (!launchOk(topLaunch)) errors.push(`${file}: loadouts.launch: "installed-here" or "all"`)
  const hit = entries.find(([k]) => expandHome(k, home) === dir)
  if (dir === defaultDir) {
    if (hit) errors.push(`${file}: loadouts.accounts["${hit[0]}"] is the default config dir, which uses the top-level loadouts keys; move them there`)
    return { layer: top, configDir: dir, source: 'default', key: null, dir: join(fleetDir, 'loadouts'), extraSettings: null }
  }
  if (!hit) return { layer: {}, configDir: dir, source: 'none', key: null, dir: null, extraSettings: null }
  const [key, entry] = hit
  const { dir: d, extraSettings: x, launch: _launch, ...layer } = obj(entry)
  const path = (v) => (typeof v === 'string' && v ? expandHome(v, home, fleetDir) : null)
  return { layer, configDir: dir, source: 'account', key, dir: path(d), extraSettings: path(x) }
}

/** One line naming the user layer this account got (for `doctor` and `show --why`). */
export function accountLine(account) {
  if (!account) return 'user layer: default'
  if (account.source === 'default') return `user layer: default account (${account.configDir}): top-level loadouts keys`
  if (account.source === 'none') return `user layer: none: no loadouts.accounts entry for ${account.configDir} (repo and tree layers still apply)`
  return `user layer: loadouts.accounts["${account.key}"] (${account.configDir})${account.extraSettings ? `; extraSettings ${account.extraSettings}` : ''}`
}

const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {})
const list = (v) => (Array.isArray(v) ? v : v == null ? [] : [v])

// ---------- patch grammar ----------

/** `code-review=name-only` → { name: 'code-review', mode: 'name-only' } */
export function parseItem(kind, raw) {
  const s = String(raw).trim()
  const i = kind === 'skills' ? s.lastIndexOf('=') : -1
  if (i > 0) return { name: s.slice(0, i), mode: s.slice(i + 1) }
  return { name: s, mode: undefined }
}

/** `skills:code-review=name-only` (a `--add` / `--trim` flag) → [kind, item] */
export function parseFlagItem(text) {
  const i = String(text).indexOf(':')
  const kind = i > 0 ? text.slice(0, i) : ''
  if (!KINDS.includes(kind) && kind !== 'browser') throw new Error(`"${text}": expected <kind>:<item>, kind one of ${KINDS.join(', ')}`)
  return [kind, text.slice(i + 1)]
}

const globRe = (p) => new RegExp(`^${p.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`)
export const matches = (pattern, name) => (pattern.includes('*') ? globRe(pattern).test(name) : pattern === name)

function checkItems(items, where, errors) {
  for (const [kind, v] of Object.entries(obj(items))) {
    if (!KINDS.includes(kind)) {
      errors.push(`${where}: unknown kind "${kind}" (one of ${KINDS.join(', ')})`)
      continue
    }
    if (!Array.isArray(v) || v.some((x) => typeof x !== 'string' || !x.trim())) {
      errors.push(`${where}.${kind}: must be a list of names`)
      continue
    }
    for (const raw of v) {
      const { mode } = parseItem(kind, raw)
      if (mode !== undefined && !SKILL_MODES.includes(mode)) errors.push(`${where}.${kind}: "${raw}": mode must be one of ${SKILL_MODES.join(', ')}`)
    }
  }
}

function checkScalars(p, where, errors) {
  if (p.browser !== undefined && typeof p.browser !== 'boolean') errors.push(`${where}.browser: true or false`)
  if (p.memory !== undefined && (typeof p.memory !== 'string' || !p.memory)) errors.push(`${where}.memory: "shared", "off" or a folder`)
  if (p.env !== undefined) {
    for (const [k, v] of Object.entries(obj(p.env))) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) errors.push(`${where}.env: "${k}" is not a variable name`)
      else if (SECRET_ENV.test(k)) errors.push(`${where}.env: "${k}" looks like a secret; loadouts carry non-secret selectors only`)
      else if (/^FLEET_(LOADOUT|LOADOUT_HOOKS|LOADOUT_BY|LOADOUT_SIG|LOADOUT_ADD|LOADOUT_TRIM|ZONES)$/.test(k)) errors.push(`${where}.env: "${k}" is set by the launcher`)
      if (typeof v !== 'string') errors.push(`${where}.env.${k}: must be a string`)
    }
  }
  if (p.rules !== undefined && !Array.isArray(obj(p.rules).exclude)) errors.push(`${where}.rules: { "exclude": [globs] }`)
}

/** Schema check of every layer and definition. @returns {string[]} errors */
export function validate({ layers, defs }) {
  const errors = []
  for (const layer of ['base', 'user', 'repo', 'tree']) {
    const p = obj(layers[layer])
    for (const k of Object.keys(p)) if (!LAYER_KEYS[layer].includes(k)) errors.push(`${layer}: unknown key "${k}"`)
    for (const key of ['add', 'trim', 'floor', 'never']) if (p[key] !== undefined) checkItems(p[key], `${layer}.${key}`, errors)
    if (p.always !== undefined) {
      checkItems(obj(p.always).add, `${layer}.always.add`, errors)
      checkScalars(obj(p.always), `${layer}.always`, errors)
    }
    checkScalars(p, layer, errors)
    for (const k of ['use']) if (p[k] !== undefined && typeof p[k] !== 'string') errors.push(`${layer}.${k}: a loadout name`)
    for (const [role, name] of Object.entries(obj(p.roles))) if (typeof name !== 'string') errors.push(`${layer}.roles.${role}: a loadout name`)
    const cat = obj(p.catalog)
    for (const [n, id] of Object.entries(obj(cat.plugins))) if (typeof id !== 'string' || !id) errors.push(`${layer}.catalog.plugins.${n}: a plugin id`)
    for (const [n, e] of Object.entries(obj(cat.mcp))) {
      const kinds = ['match', 'mcpJson', 'bundle'].filter((k) => obj(e)[k] !== undefined)
      if (kinds.length !== 1) errors.push(`${layer}.catalog.mcp.${n}: exactly one of match, mcpJson, bundle`)
      else if (kinds[0] === 'match' && !obj(e.match).serverUrl && !obj(e.match).serverCommand) errors.push(`${layer}.catalog.mcp.${n}.match: serverUrl or serverCommand`)
    }
  }
  for (const [name, { def, file }] of defs) {
    const where = `loadout ${name} (${file})`
    for (const k of Object.keys(obj(def))) if (!DEF_KEYS.includes(k)) errors.push(`${where}: unknown key "${k}"`)
    for (const key of ['add', 'trim']) if (def[key] !== undefined) checkItems(def[key], `${where}.${key}`, errors)
    checkScalars(def, where, errors)
    if (def.spawn !== undefined && !(Array.isArray(def.spawn) && def.spawn.every((s) => typeof s === 'string'))) errors.push(`${where}.spawn: a list of loadout names`)
    if (def.zones !== undefined && !(Array.isArray(def.zones) && def.zones.every((z) => typeof z === 'string' && /^[\w-]+$/.test(z)))) errors.push(`${where}.zones: a list of zone names`)
    if (def.asks !== undefined && !(Array.isArray(obj(def.asks).from) && def.asks.from.every((s) => typeof s === 'string'))) errors.push(`${where}.asks: { "from": ["coordinator" | "*" | <loadout>] }`)
    for (const parent of list(def.extends)) if (parent !== 'base' && !defs.has(parent)) errors.push(`${where}: extends unknown loadout "${parent}"`)
  }
  return errors
}

// ---------- resolution ----------

/** Split `dev+browser` / `+browser` into the main loadout (null: the default) and add-ons. */
export function splitName(text) {
  const parts = String(text ?? '').split('+').map((s) => s.trim())
  const main = parts.shift() || null
  return { main, addons: parts.filter(Boolean) }
}

/**
 * The role a loadout named at launch stands for: its main part when that is a key of `roles` at the repo, user or
 * base layer (`coordinator`, `coordinator+browser`), else null. Such a name resolves through `roles` (repo, then
 * user, then base) instead of naming the loadout itself, so a repo's `roles.coordinator` applies to `-l coordinator`.
 */
export function namedRole(layers, loadout) {
  const { main } = splitName(loadout)
  if (!main) return null
  return ['repo', 'user', 'base'].some((l) => Object.hasOwn(obj(layers?.[l]?.roles), main)) ? main : null
}

function roleName({ layers, role, addons }) {
  for (const layer of ['repo', 'user', 'base']) {
    const v = obj(layers[layer].roles)[role]
    if (typeof v === 'string' && v) {
      const s = splitName(v)
      if (s.main) return { main: s.main, addons: [...new Set([...s.addons, ...addons])], chosenBy: `${layer} roles` }
    }
  }
  return { main: role, addons, chosenBy: 'session' }
}

function chooseName({ layers, session, role }) {
  // A launch name that is a role: resolve it through the roles, above a tree `use`.
  const named = session.literal ? null : namedRole(layers, session.loadout)
  if (named) return roleName({ layers, role: named, addons: splitName(session.loadout).addons })
  const pick = [
    ['session', session.loadout],
    ['tree', layers.tree.use],
    ['repo', role && obj(layers.repo.roles)[role]],
    ['repo', layers.repo.use],
    ['user', role && obj(layers.user.roles)[role]],
    ['user', layers.user.use],
    ['base', role && obj(layers.base.roles)[role]],
  ]
  const found = []
  for (const [layer, v] of pick) if (typeof v === 'string' && v) found.push({ layer, ...splitName(v) })
  // "+browser" at a layer keeps the main loadout of the next layer down.
  const addons = []
  for (const f of found) {
    addons.unshift(...f.addons)
    if (f.main) return { main: f.main, addons: [...new Set(addons)], chosenBy: f.layer }
  }
  return { main: 'base', addons: [...new Set(addons)], chosenBy: found[0]?.layer ?? 'base' }
}

function expand(name, defs, seen, out, errors) {
  if (name === 'base') return out
  if (seen.includes(name)) {
    errors.push(`loadout cycle: ${[...seen, name].join(' → ')}`)
    return out
  }
  const d = defs.get(name)
  if (!d) {
    errors.push(`unknown loadout "${name}"`)
    return out
  }
  for (const parent of list(d.def.extends)) expand(parent, defs, [...seen, name], out, errors)
  if (!out.some((x) => x.name === name)) out.push({ name, ...d })
  return out
}

/**
 * Resolve the layers into one loadout.
 * @param {object} loaded from loadLayers
 * @param {{ loadout?: string, role?: string, add?: string[], trim?: string[] }} session launch flags
 */
export function resolveLoadout(loaded, session = {}) {
  const { layers, defs } = loaded
  const errors = [...(loaded.errors ?? []), ...validate(loaded)]
  const warnings = []
  const role = (session.literal ? null : namedRole(layers, session.loadout)) || session.role || null
  const { main, addons, chosenBy } = chooseName({ layers, session, role })
  const chain = expand(main, defs, [], [], errors)
  for (const a of addons) expand(a, defs, [], chain, errors)

  const ops = Object.fromEntries(KINDS.map((k) => [k, []]))
  const scalars = { browser: { value: false, by: 'default' }, memory: { value: 'shared', by: 'default' }, env: {}, rulesExclude: [] }
  const apply = (patch, by) => {
    const p = obj(patch)
    for (const [key, on] of [['add', true], ['trim', false]])
      for (const [kind, items] of Object.entries(obj(p[key])))
        if (KINDS.includes(kind)) for (const raw of list(items)) ops[kind].push({ ...parseItem(kind, raw), on, by })
    if (typeof p.browser === 'boolean') scalars.browser = { value: p.browser, by }
    if (typeof p.memory === 'string' && p.memory) scalars.memory = { value: p.memory, by }
    for (const [k, v] of Object.entries(obj(p.env))) if (typeof v === 'string') scalars.env[k] = { value: v, by }
    for (const g of list(obj(p.rules).exclude)) if (typeof g === 'string') scalars.rulesExclude.push({ value: g, by })
  }

  apply(layers.base, 'base')
  apply(layers.user.always, 'user always')
  for (const { name, def } of chain) apply(def, `loadout ${name}`)
  apply(layers.user, 'user')
  apply(layers.repo, 'repo')
  apply(layers.tree, 'tree')
  const sessionPatch = { add: {}, trim: {} }
  for (const [key, flags] of [['add', session.add], ['trim', session.trim]])
    for (const f of list(flags)) {
      try {
        const [kind, item] = parseFlagItem(f)
        if (kind === 'browser') sessionPatch.browser = key === 'add'
        else (sessionPatch[key][kind] ??= []).push(item)
      } catch (e) {
        errors.push(e.message)
      }
    }
  apply(sessionPatch, 'session')

  const floor = []
  for (const [kind, items] of Object.entries(obj(layers.base.floor))) for (const raw of list(items)) floor.push({ kind, pattern: parseItem(kind, raw).name })
  const never = []
  for (const layer of ['user', 'repo'])
    for (const [kind, items] of Object.entries(obj(layers[layer].never))) for (const raw of list(items)) never.push({ kind, pattern: parseItem(kind, raw).name, by: layer })
  for (const layer of ['tree']) if (layers[layer].never) warnings.push(`${layer}: "never" is honoured only at the user and repo layers`)

  for (const kind of KINDS)
    for (const op of ops[kind]) {
      if (!op.on && floor.some((f) => f.kind === kind && (matches(f.pattern, op.name) || matches(op.name, f.pattern))))
        warnings.push(`${op.by}: can't trim ${kind}:${op.name}; the base floor keeps it`)
      const n = never.find((x) => x.kind === kind && (matches(x.pattern, op.name) || matches(op.name, x.pattern)))
      if (op.on && n && op.by !== 'base') warnings.push(`${op.by}: ${kind}:${op.name} is blocked by "never" (${n.by})`)
    }

  const catalog = { plugins: {}, mcp: {} }
  for (const layer of ['base', 'user', 'repo']) {
    Object.assign(catalog.plugins, obj(obj(layers[layer].catalog).plugins))
    Object.assign(catalog.mcp, obj(obj(layers[layer].catalog).mcp))
  }
  const portal = obj(layers.repo.portal).url ? obj(layers.repo.portal) : obj(layers.user.portal).url ? obj(layers.user.portal) : null

  const resolved = {
    name: [main, ...addons].join('+'),
    main,
    addons,
    chosenBy,
    role,
    // the session's launch flags, recorded at launch (FLEET_LOADOUT_ADD/TRIM) so `loadout now` resolves the same (#383)
    flags: { add: list(session.add).map(String), trim: list(session.trim).map(String) },
    chain: chain.map((c) => c.name),
    ops,
    floor,
    never,
    browser: scalars.browser,
    memory: scalars.memory,
    env: scalars.env,
    rulesExclude: scalars.rulesExclude,
    spawn: chain.reduce((acc, c) => (Array.isArray(c.def.spawn) ? c.def.spawn : acc), []),
    // zones (#258) the session holds: every loadout in the chain and each add-on adds its own (`dev+mail` holds mail)
    zones: [...new Set(chain.flatMap((c) => (Array.isArray(c.def.zones) ? c.def.zones : [])))],
    asks: { from: chain.reduce((acc, c) => (Array.isArray(obj(c.def.asks).from) ? c.def.asks.from : acc), ['coordinator']) },
    describe: chain.findLast?.((c) => c.def.describe)?.def.describe ?? null,
    catalog,
    portal,
    budgets: obj(layers.base.budgets),
    files: loaded.files ?? {},
    account: loaded.account ?? null,
    warnings,
    errors,
  }
  resolved.items = Object.fromEntries(KINDS.map((k) => [k, listItems(resolved, k)]))
  return resolved
}

/**
 * Is this item on in the resolved loadout? The floor keeps it on, a never keeps it off, else the last
 * patch that mentions it decides; nothing mentions it: off.
 * @returns {{ on: boolean, mode?: string, by: string }}
 */
export function itemState(resolved, kind, name) {
  if (resolved.floor.some((f) => f.kind === kind && matches(f.pattern, name))) {
    const last = resolved.ops[kind].findLast((o) => o.on && matches(o.name, name))
    return { on: true, mode: last?.mode, by: 'base floor' }
  }
  const n = resolved.never.find((x) => x.kind === kind && matches(x.pattern, name))
  if (n) return { on: false, by: `never (${n.by})` }
  for (let i = resolved.ops[kind].length - 1; i >= 0; i--) {
    const o = resolved.ops[kind][i]
    if (matches(o.name, name)) return { on: o.on && o.mode !== 'off', mode: o.on ? o.mode : undefined, by: o.by }
  }
  return { on: false, by: 'not added' }
}

/** Every name or pattern a patch mentioned for this kind, with its final state. */
function listItems(resolved, kind) {
  const seen = new Set()
  const out = []
  for (const o of resolved.ops[kind]) {
    if (seen.has(o.name)) continue
    seen.add(o.name)
    out.push({ name: o.name, ...itemState(resolved, kind, o.name) })
  }
  return out
}

/**
 * A short fingerprint of what a resolved loadout switches (items, browser, memory, env, zones, spawn, rules). The
 * launcher records it as FLEET_LOADOUT_SIG; `loadout now` compares it with today's resolution of the same name (#383).
 */
export function loadoutSig(r) {
  const shape = {
    items: Object.fromEntries(KINDS.map((k) => [k, (r.items?.[k] ?? []).map((i) => [i.name, i.on, i.mode ?? null]).sort((a, b) => String(a[0]).localeCompare(String(b[0])))])),
    browser: r.browser?.value ?? false,
    memory: r.memory?.value ?? null,
    env: Object.entries(r.env ?? {}).map(([k, v]) => `${k}=${v.value}`).sort(),
    zones: [...(r.zones ?? [])].sort(),
    spawn: [...(r.spawn ?? [])].sort(),
    rules: (r.rulesExclude ?? []).map((x) => x.value).sort(),
  }
  return createHash('sha256').update(JSON.stringify(shape)).digest('hex').slice(0, 12)
}

/** Everything on disk, resolved for one session. */
export function resolveFromDisk(opts = {}, session = {}) {
  return resolveLoadout(loadLayers(opts), session)
}

// ---------- catalog (for coordinators) ----------

/** One short line per loadout a coordinator can start: name: what it is (cost). */
export function catalogLines(loaded, { width = 110 } = {}) {
  const lines = []
  const describe = (name, def) => {
    if (def.describe) return def.describe
    const adds = Object.entries(obj(def.add)).map(([k, v]) => `${k} ${list(v).join(',')}`)
    if (def.browser) adds.push('browser')
    return [def.extends ? `${list(def.extends).join('+')} +` : '', adds.join('; ') || 'nothing extra'].join(' ').trim()
  }
  lines.push(clip(`base: ${loaded.layers.base.describe ?? 'the bare base'}`, width))
  for (const [name, { def }] of [...loaded.defs].sort(([a], [b]) => a.localeCompare(b))) {
    const tail = [def.when ? `when: ${def.when}` : '', def.cost ? `~${def.cost}` : ''].filter(Boolean).join('; ')
    lines.push(clip(`${name}: ${describe(name, def)}${tail ? ` (${tail})` : ''}`, width))
  }
  return lines
}
const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)
