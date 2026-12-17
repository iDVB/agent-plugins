#!/usr/bin/env node
/**
 * loadout — resolve, inspect and launch fleet loadouts (README § Loadouts).
 *
 *   loadout show [name] [--role R] [--add kind:x] [--trim kind:x] [--why] [--json]
 *   loadout now [--harness claude|codex]  this session's loadout, how it was chosen, what it switches, what can stack
 *                                          on it, and edits since launch (#383; loadout-now.mjs). No model work
 *   loadout list [--brief]                 one line per loadout a coordinator can start (≤0.3k tokens)
 *   loadout doctor                         config errors, names that match nothing, unclassified inventory
 *   loadout check [--ci]                   the same as a gate: exit 1 on errors, names matching nothing, a missing
 *                                          connector flag; --ci (or CI set) runs the static checks only (loadout-check.mjs)
 *   loadout compile [name] [--format json|shell|settings] [--name agent] [--coordinator c]
 *   loadout exec [name] [--role R] [--name agent] [--coordinator c] [--allow-untrusted-hooks] -- <claude|codex|agy> [args…]
 *                                          on Codex, refuses (exit 3) while Codex doesn't trust the fleet plugins' hooks
 *   loadout add <layer>                    restart this session in place on <current>+<layer>, conversation kept (#441;
 *                                          loadout-add.mjs)
 *   loadout restart                        the same restart on the same loadout, e.g. to load a plugin update (#445)
 *   loadout account [<id>] [--no-restart]  the Claude accounts and the account each live session runs on; with an id,
 *                                          choose it for its group and restart this repo's live sessions on another
 *                                          account in place, conversation kept, the caller last (#450; account.mjs)
 *   loadout inventory [--refresh]          what this path can load (cached in .fleet/cache/)
 *   loadout measure [name…] [--real] [--no-log] [--model m]
 *   loadout measure --report [name…]       before/after per loadout from the metrics log (loadout-record.mjs)
 *   loadout setup <shell|status|write|team|off> [--shell zsh|bash|fish] [--rc file] [--yes]
 *                                          the portable claude() rc line (loadout-setup.mjs, /fleet:loadout)
 *   loadout sync codex [loadout…] [--write] print (and with --write, write) $CODEX_HOME/fleet-<loadout>.config.toml
 *
 * `name` is `<loadout>[+<add-on>…]`; `+browser` alone keeps the default loadout and adds browser.
 * `--help` / `-h` on any command prints that command's usage and does nothing else (#449).
 * Nothing here writes a settings or config file (only the inventory cache and the metrics log under `.fleet/`),
 * except `sync codex --write`, which the person runs.
 */
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { accountName, accountOfDir, accountsConfig, groupOf, launchAccount, readChoice, sessionConfigDir, writeChoice } from './account.mjs'
import { checkLines, connectorErrors, usedPlugins } from './loadout-check.mjs'
import { codexHookTrust, TRUST_FIX } from './loadout-codex-trust.mjs'
import { codexHome, codexInventory, codexState, existingProfiles, ownedCodexFlags, profilePath, profileToml } from './loadout-codex.mjs'
import { alwaysOnLine, userSkillsNotHere, catalogServerNames, compileClaude, compileCodex, compileEnvOnly, inventoryServer, ownedFlagsIn, pluginOrigin, toolForm, withoutTree } from './loadout-compile.mjs'
import { launchDrops } from './loadout-drops.mjs'
import { detach, detachBatch, herdrDefault, plan as planAdd, sessionOf as sessionOfEnv } from './loadout-add.mjs'
import { nowLines } from './loadout-now.mjs'
import { cachedInventory, claudeConfigDir, compositionProbe, inventory, logMetric, METRICS_FILE, REAL_MODEL, realTurn } from './loadout-inventory.mjs'
import { readMetrics, report } from './loadout-record.mjs'
import { accountLine, catalogLines, KINDS, loadLayers, matches, resolveLoadout, treeRoot } from './loadout-resolve.mjs'
import { copyLine, LAUNCHER_SRC, setup } from './loadout-setup.mjs'
import { repoFacts, repoRootOf, teamWarnings } from './loadout-team.mjs'
import { launchUpdate } from './auto-update.mjs'
import { isMain } from './lib/is-main.mjs'
import { addressOf, gitInfo, isCoordinatorSession, liveAgents, selfAddress, sessionForPane } from './registry.mjs'
import { claudeDir, leftoverLines, ownMarketplace, readClaude } from './update.mjs'

export const COMMANDS = {}

/** argv → { cmd, name, opts, rest } (rest: the harness command after `--`). */
export function parseArgs(argv) {
  const opts = { add: [], trim: [], flags: new Set() }
  const positional = []
  let rest = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const val = () => {
      if (i + 1 >= argv.length) throw new Error(`${a} needs a value`)
      return argv[++i]
    }
    if (a === '--') {
      rest = argv.slice(i + 1)
      break
    } else if (a === '--loadout' || a === '-l') opts.loadout = val()
    else if (a === '--role') opts.role = val()
    else if (a === '--add') opts.add.push(val())
    else if (a === '--trim') opts.trim.push(val())
    else if (a === '--cwd') opts.cwd = val()
    else if (a === '--name') opts.name = val()
    else if (a === '--coordinator') opts.coordinator = val()
    else if (a === '--model') opts.model = val()
    else if (a === '--format') opts.format = val()
    else if (a === '--shell') opts.shell = val()
    else if (a === '--rc') opts.rc = val()
    else if (a === '--harness') opts.harness = val()
    else if (a === '-h') opts.flags.add('help')
    else if (a.startsWith('--')) opts.flags.add(a.slice(2))
    else positional.push(a)
  }
  const [cmd = 'help', ...more] = positional
  if (more[0] && !opts.loadout) opts.loadout = more.shift()
  return { cmd, opts, positional: more, rest }
}

export function sessionOf(opts, env = process.env) {
  return { loadout: opts.loadout, role: opts.role ?? env.FLEET_ROLE, add: opts.add, trim: opts.trim }
}

// ---------- show ----------

export function showText(r, { why = false, inv = null } = {}) {
  const lines = [`loadout ${r.name} (chosen by ${r.chosenBy}${r.role ? `; role ${r.role}` : ''})`]
  if (r.chain.length) lines.push(`chain: ${['base', ...r.chain].join(' → ')}`)
  for (const kind of KINDS) {
    const on = r.items[kind].filter((i) => i.on)
    const off = r.items[kind].filter((i) => !i.on)
    const fmt = (i) => `${i.name}${i.mode && i.mode !== 'on' ? `=${i.mode}` : ''}${why ? ` (${i.by})` : ''}`
    const names = on.map(fmt)
    // The browser switch brings the claude-in-chrome server; list it with the others so the MCP line is complete.
    if (kind === 'mcp' && r.browser.value && !on.some((i) => i.name === 'claude-in-chrome')) names.push(`claude-in-chrome${why ? ' (browser: on)' : ''}`)
    let text = names.join(', ') || '—'
    if (off.length && (why || on.some((i) => i.name.includes('*')))) text += `; off: ${off.map(fmt).join(', ')}`
    lines.push(`${kind}: ${text}`)
  }
  lines.push(`browser: ${r.browser.value ? 'on' : 'off'}${why ? ` (${r.browser.by})` : ''} · memory: ${r.memory.value}${why ? ` (${r.memory.by})` : ''}`)
  const env = Object.entries(r.env)
  if (env.length) lines.push(`env: ${env.map(([k, v]) => `${k}=${v.value}${why ? ` (${v.by})` : ''}`).join(', ')}`)
  if (why && r.account) lines.push(accountLine(r.account))
  const always = why ? alwaysOnLine(inv) : null
  if (always) lines.push(always)
  const missing = why ? userSkillsNotHere(r, inv) : []
  if (missing.length) lines.push(`not in this tree (user layer, no warning): ${missing.join(', ')}`)
  for (const w of r.warnings) lines.push(`warning: ${w}`)
  for (const e of r.errors) lines.push(`error: ${e}`)
  return lines.join('\n')
}

COMMANDS.show = ({ opts, ctx }) => {
  const r = resolveLoadout(loadLayers(ctx), sessionOf(opts))
  if (opts.flags.has('json')) {
    const { ops, ...rest } = r
    ctx.out(JSON.stringify(rest, null, 2))
  } else {
    const why = opts.flags.has('why')
    // --why names what no loadout switches, from the cached inventory (never probes)
    const inv = why ? (ctx.showInventory ?? (() => cachedInventory({ cwd: ctx.cwd ?? process.cwd(), home: ctx.home })))() : null
    ctx.out(showText(r, { why, inv }))
  }
  return r.errors.length ? 1 : 0
}

// ---------- now ----------

COMMANDS.now = ({ opts, ctx }) => {
  const env = ctx.env ?? process.env
  const r = nowLines(loadLayers(ctx), { env, show: (x) => showText(x), harness: opts.harness, bin: ctx.bin, mcpJson: ctx.readMcpJson?.() ?? null })
  ctx.out(r.lines.join('\n'))
  return r.errors.length ? 1 : 0
}

// ---------- list ----------

COMMANDS.list = ({ opts, ctx }) => {
  const loaded = loadLayers(ctx)
  if (opts.flags.has('brief')) {
    ctx.out(['Loadouts (start the smallest that fits; add-ons stack with +):', ...catalogLines(loaded)].join('\n'))
    return 0
  }
  ctx.out(['base', ...loaded.defs.keys()].join('\n'))
  return 0
}

// ---------- doctor ----------

/** Config checks that need no inventory. @returns {{ errors: string[], warnings: string[] }} */
export function doctorConfig(loaded, { mcpJson = null } = {}) {
  const errors = new Set(loaded.errors)
  const warnings = new Set()
  const names = ['base', ...loaded.defs.keys()]
  const known = (n) => n === '*' || names.includes(n)
  for (const layer of ['user', 'repo']) {
    const l = loaded.layers[layer]
    for (const [role, n] of Object.entries(l.roles ?? {}))
      for (const part of String(n).split('+').filter(Boolean)) if (!known(part)) errors.add(`${layer}.roles.${role}: unknown loadout "${part}"`)
  }
  // Resolve every loadout once: errors and warnings in any of them show up here.
  for (const n of names) {
    const r = resolveLoadout(loaded, { loadout: n, literal: true })
    for (const e of r.errors) errors.add(e)
    for (const w of r.warnings) warnings.add(`${n}: ${w}`)
    for (const i of r.items.mcp) {
      if (!i.on) continue
      const entry = r.catalog.mcp[i.name]
      if (!entry) warnings.add(`${n}: mcp "${i.name}" is in no catalog, so it matches nothing`)
      else if (entry.mcpJson && mcpJson && !mcpJson.mcpServers?.[entry.mcpJson]) warnings.add(`${n}: mcp "${i.name}" names "${entry.mcpJson}", which .mcp.json does not define`)
      else if (entry.bundle && !r.portal) errors.add(`${n}: mcp "${i.name}" is a portal bundle but no layer sets portal.url`)
    }
  }
  return { errors: [...errors], warnings: [...warnings] }
}

/** Codex hook trust for this CODEX_HOME (#270); `ctx.codexTrust` stands in for it in tests. */
const trustFor = (ctx) => (ctx.codexTrust ?? codexHookTrust)({ home: ctx.codexHome ?? codexHome() })

/** The Claude config dir sessions here use (one per account, #285): plugins, sessions and logins live there. */
export function configDirLine(ctx) {
  const set = (ctx.env ?? process.env).CLAUDE_CONFIG_DIR
  return `claude config dir: ${claudeConfigDir({ home: ctx.home, configDir: set ?? '' })} (${set ? 'CLAUDE_CONFIG_DIR' : 'default'})`
}

/**
 * Which fleet the launcher would use here and why (#313), plus a warning when the install records' versions differ
 * (#307) or this session loaded another copy than the one installed here (#378); imported late: the launcher imports
 * this file.
 */
async function launcherHere(ctx) {
  try {
    const { launcherLine, installSkewLine, loadedSkewLines } = await import(pathToFileURL(LAUNCHER_SRC).href)
    const where = { cwd: ctx.cwd ?? process.cwd(), env: ctx.env ?? process.env, home: ctx.home }
    // #378: the copy this session loaded (PATH) against the one installed here
    // #384: a launcher copy too old to hand off to the fleet here
    return [launcherLine(where), installSkewLine(where), ...(loadedSkewLines?.(where) ?? []), copyLine(where)].filter(Boolean).join('\n')
  } catch (e) {
    return `launcher here: unknown (${e.message.split('\n')[0]})`
  }
}

/** #313: per-folder fleet/guard/extras records beside this account's user-scope install (update.mjs leftoverLines). */
function pluginScopeLines(ctx) {
  try {
    const env = ctx.env ?? process.env
    const market = ownMarketplace()
    return market ? leftoverLines(readClaude(claudeDir(env, ctx.home), market), { cwd: ctx.cwd ?? process.cwd() }) : []
  } catch {
    return []
  }
}

COMMANDS.doctor = async ({ ctx }) => {
  const loaded = loadLayers(ctx)
  const trust = trustFor(ctx)
  const { errors, warnings } = doctorConfig(loaded, { mcpJson: ctx.readMcpJson?.() ?? null })
  // A team repo (#395): user-layer items that name the repo's own things belong in the repo.
  const facts = repoFacts(repoRootOf(loaded.files.repo))
  warnings.push(...teamWarnings(loaded, facts))
  const extra = ctx.doctorInventory?.(loaded) ?? { errors: [], warnings: [], notes: [] }
  const lines = [
    `layers: ${['base', 'user', 'repo', 'tree'].map((l) => `${l} ${loaded.files[l] ? 'yes' : '—'}`).join(', ')}`,
    `loadouts: ${['base', ...loaded.defs.keys()].join(', ')}`,
    configDirLine(ctx),
    accountLine(loaded.account),
    await (ctx.launcherHere ?? launcherHere)(ctx),
    ...(ctx.pluginScopes ?? pluginScopeLines)(ctx),
    ...[...errors, ...extra.errors].map((e) => `error: ${e}`),
    ...[...warnings, ...extra.warnings].map((w) => `warning: ${w}`),
    ...(extra.notes ?? []),
    ...trust.lines.map((l) => (trust.plugins.some((p) => p.status === 'stale' && l.includes(` ${p.id} `)) ? `warning: ${l}` : l)),
  ]
  if (!errors.length && !extra.errors.length) lines.push('ok: every loadout resolves')
  ctx.out(lines.join('\n'))
  return errors.length + extra.errors.length ? 1 : 0
}

COMMANDS.check = ({ opts, ctx }) => {
  const loaded = loadLayers(ctx)
  const mcpJson = ctx.readMcpJson?.() ?? null
  const ci = opts.flags.has('ci') || Boolean((ctx.env ?? process.env).CI)
  const inv = ci ? null : (ctx.checkInventory ?? (() => cachedInventory({ cwd: ctx.cwd ?? process.cwd(), home: ctx.home })))()
  const skipWhy = ci ? 'CI: no inventory' : 'no cached inventory; run `loadout inventory` first'
  const { lines, failed } = checkLines({ config: doctorConfig(loaded, { mcpJson }), inventory: inv ? doctorInventory(loaded, inv, { mcpJson }) : null, inv, skipWhy, used: inv ? usedPlugins(loaded) : new Set() })
  ctx.out(lines.join('\n'))
  return failed ? 1 : 0
}

// ---------- compile / exec ----------

const argValue = (args, flag) => {
  const i = args.findIndex((a) => a === flag || a.startsWith(`${flag}=`))
  if (i < 0) return undefined
  return args[i].includes('=') ? args[i].split('=').slice(1).join('=') : args[i + 1]
}
const shellQuote = (s) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`)

/** Resolve + compile for one harness. Claude Code's inventory is probed once, then cached. */
export function compileFor(ctx, opts, harness = 'claude') {
  const env = ctx.env ?? process.env
  const r = resolveLoadout(loadLayers(ctx), sessionOf(opts, env))
  // #449: a coordinator is coordinator@<place>; it never carries a task name (an inherited one least of all)
  const copts = { mcpJson: ctx.readMcpJson(), agentName: isCoordinatorLoadout(r) ? undefined : opts.name, coordinator: opts.coordinator ?? env.FLEET_COORDINATOR }
  if (harness === 'codex') {
    const cwd = ctx.cwd ?? process.cwd()
    const home = ctx.codexHome ?? codexHome()
    const loaded = loadLayers(ctx)
    return { r, ...compileCodex(r, { ...copts, loaded, home, inventory: () => (ctx.codexInventory ?? codexInventory)({ cwd: treeRoot(cwd) ?? cwd, home }) }) }
  }
  if (harness !== 'claude') return { r, ...compileEnvOnly(r, harness, copts) }
  let inv = null
  try {
    // #450: probe the account this launch uses (ctx.env), not the one this process inherited
    inv = (ctx.inventory ?? inventory)({ cwd: ctx.cwd ?? process.cwd(), home: ctx.home, configDir: env.CLAUDE_CONFIG_DIR ?? '', env })
  } catch (e) {
    // #357: without an inventory no plugin is known, so plugin servers never reach the allow-list. A launch refuses
    // that partial loadout (the launcher then starts claude without a loadout and says so); compile and show warn.
    if (opts.launch) r.errors.push(`${e.message}; not launching on a partial loadout (no plugins known, so their MCP servers would be blocked). Retry, or run \`loadout inventory --refresh\` to see the probe's error`)
    else r.warnings.push(`${e.message}; compiled without an inventory, so only named items are switched`)
  }
  return { r, ...compileClaude(r, inv, { ...copts, extraSettings: readExtraSettings(r, ctx) }) }
}

/** A loadout that runs a coordinator: the coordinator role, or a loadout whose first part is coordinator. */
export const isCoordinatorLoadout = (r) => r?.role === 'coordinator' || String(r?.name ?? '').split('+')[0] === 'coordinator'

/** The account entry's `extraSettings` file (#292) as { file, value }; unreadable: an error on the loadout. */
function readExtraSettings(r, ctx) {
  const file = r.account?.extraSettings
  if (!file) return null
  try {
    const value = JSON.parse((ctx.readFile ?? ((f) => readFileSync(f, 'utf8')))(file))
    if (value && typeof value === 'object' && !Array.isArray(value)) return { file, value }
    r.errors.push(`${file} (extraSettings): not a JSON object`)
  } catch (e) {
    r.errors.push(`${file} (extraSettings): ${e.code === 'ENOENT' ? 'missing' : e.message}`)
  }
  return null
}

COMMANDS.compile = ({ opts, ctx }) => {
  const c = compileFor(ctx, opts, opts.flags.has('codex') ? 'codex' : 'claude')
  for (const w of c.warnings) ctx.err(`loadout: ${w}`)
  for (const e of c.errors) ctx.err(`loadout: error: ${e}`)
  if (c.errors.length) return 1
  const fmt = opts.format ?? 'json'
  if (fmt === 'settings') ctx.out(JSON.stringify(c.settings, null, 2))
  else if (fmt === 'shell') ctx.out(c.args.map(shellQuote).join(' '))
  else ctx.out(JSON.stringify(c.args))
  return 0
}

COMMANDS.exec = async ({ opts, rest, ctx }) => {
  if (!rest.length) throw new Error('usage: loadout exec [name] [options] -- <claude|codex|agy> [args…]')
  const harness = basename(rest[0])
  // #483: one restart is enough. Before the session starts, update to a newer release if there is one, so the session
  // loads it. Lines go straight to stderr (a launcher buffers ctx.err until launch; this one can take a while).
  const preLaunch = async (env) => {
    if (harness !== 'claude' && harness !== 'codex') return env
    try {
      const say = ctx.note ?? ((l) => process.stderr.write(`${l}\n`))
      const r = await (ctx.launchUpdate ?? launchUpdate)({ harness, env, home: ctx.home, cwd: ctx.cwd ?? process.cwd(), onLine: say })
      return r.env
    } catch (e) {
      ;(ctx.note ?? ctx.err)(`fleet: plugin update check skipped (${String(e?.message ?? e).split('\n')[0]})`)
      return env
    }
  }
  // Codex: before the hook-trust check below, so an update's new hooks are what it checks.
  if (harness === 'codex') ctx = { ...ctx, env: await preLaunch(ctx.env ?? process.env) }
  const owned = ownedFlagsIn(rest.slice(1))
  if (harness === 'claude' && owned.length) throw new Error(`${owned.join(', ')}: the loadout sets these; change the loadout instead`)
  const ownedCodex = harness === 'codex' ? ownedCodexFlags(rest.slice(1)) : []
  if (ownedCodex.length) throw new Error(`${ownedCodex.join(', ')}: the loadout sets these; change the loadout instead`)
  opts.name ??= argValue(rest, '--name') ?? argValue(rest, '-n')
  // #270: after a plugin update Codex skips the plugin's hooks (the guard's too) until the person trusts them again
  if (harness === 'codex' && !opts.flags.has('allow-untrusted-hooks')) {
    const t = trustFor(ctx)
    if (!t.ok) {
      const stale = t.plugins.filter((p) => p.status === 'stale').map((p) => `${p.id} ${p.version}`)
      ctx.err(`loadout: Codex doesn't trust the hooks of ${stale.join(', ')}, so it would run them unguarded: ${TRUST_FIX} (or pass --allow-untrusted-hooks)`)
      return 3
    }
  }
  // #450: the Claude account is read now, from the account choice, never from the shell's inherited CLAUDE_CONFIG_DIR
  // (a Herdr pane's shell keeps the one it started with). FLEET_ACCOUNT=keep launches on the inherited one.
  let launchEnv = ctx.env ?? process.env
  let args = rest.slice(1)
  if (harness === 'claude' && launchEnv.FLEET_ACCOUNT !== 'keep') {
    const la = (ctx.launchAccount ?? launchAccount)({ env: launchEnv, home: ctx.home })
    if (la) {
      if (la.changed) ctx.err(`loadout: starting on account ${accountName(la.to, ctx.home)}, the account choice (${la.via}); this shell had ${la.from.id}`)
      launchEnv = la.env
      ctx = { ...ctx, env: launchEnv }
      args = crossAccountResume(args, la.to, { env: launchEnv, err: ctx.err, home: ctx.home })
    }
  }
  // Claude: after the account choice, so the update is for the account this session starts on.
  if (harness === 'claude') {
    launchEnv = await preLaunch(launchEnv)
    ctx = { ...ctx, env: launchEnv }
  }
  const c = compileFor(ctx, { ...opts, launch: true }, harness)
  for (const w of c.warnings) ctx.err(`loadout: ${w}`)
  if (c.errors.length) {
    for (const e of c.errors) ctx.err(`loadout: error: ${e}`)
    return 1
  }
  // #307, #394: one stderr line per thing this loadout drops that the repo has (never in the session's context)
  if (harness === 'claude') {
    const cwd = ctx.cwd ?? process.cwd()
    for (const l of launchDrops({ root: treeRoot(cwd), loadout: c.r.name, settings: c.settings, mcpJson: ctx.readMcpJson(), env: launchEnv, repoMcp: c.repoMcp })) ctx.err(l)
  }
  const spawnEnv = { ...launchEnv, ...c.env }
  // #449: a coordinator never carries a task name forward, not even one its shell inherited
  if (isCoordinatorLoadout(c.r)) delete spawnEnv.FLEET_AGENT_NAME
  const spawn = ctx.spawn ?? ((cmd, a, env) => spawnSync(cmd, a, { stdio: 'inherit', env }).status ?? 1)
  return spawn(rest[0], [...c.args, ...args], spawnEnv)
}

/**
 * A `--resume <id>` of a session that ran on another account than `to` (#450): Claude Code continues such a session
 * only in a copy (interactive resume stops at "This session belongs to another account" until a person picks;
 * `--allow-account-switch` works only with --print). So add `--fork-session`: the conversation continues under a new
 * session id on `to`, and the original stays as it was. Unknown account: left alone.
 */
export function crossAccountResume(args, to, { env = process.env, err = () => {}, home, configDirOf = sessionConfigDir } = {}) {
  if (args.includes('--fork-session')) return args
  const i = args.findIndex((a) => a === '--resume' || a === '-r' || a.startsWith('--resume='))
  if (i < 0) return args
  const id = args[i].startsWith('--resume=') ? args[i].slice('--resume='.length) : args[i + 1]
  if (!id || id.startsWith('-')) return args
  const dir = configDirOf(id, { env, home })
  if (!dir) return args
  const cfg = accountsConfig(env, home)
  const from = accountOfDir(cfg, dir, home ?? env.HOME)
  if (!from || from.configDir === to.configDir) return args
  err(`loadout: session ${id.slice(0, 8)} ran on account ${from.id}; it continues on ${to.id} in a copy with a new session id (--fork-session), the conversation kept`)
  return [...args.slice(0, i + (args[i].includes('=') ? 1 : 2)), '--fork-session', ...args.slice(i + (args[i].includes('=') ? 1 : 2))]
}

// ---------- add (#441) ----------

/**
 * `loadout add <layer>`: restart this session in place on `<current>+<layer>`, conversation kept (loadout-add.mjs).
 * ctx: { env, herdr(args) → stdout, detach(planFile, env), writePlan(plan) → file }.
 */
COMMANDS.add = ({ opts, ctx }) => {
  const env = ctx.env ?? process.env
  const layer = opts.loadout
  if (!layer || layer.includes('+')) throw new Error('usage: loadout add <layer> (one layer; `loadout list --brief` names them)')
  const current = env.FLEET_LOADOUT || 'base'
  const r = resolveLoadout(loadLayers(ctx), { loadout: `${current}+${layer}`, role: env.FLEET_ROLE, add: [], trim: [] })
  if (r.errors.length) {
    for (const e of r.errors) ctx.err(`loadout: error: ${e}`)
    return 1
  }
  if (current.split('+').includes(layer)) {
    ctx.out(`${layer} is already in this session's loadout (${current}); nothing to add.`)
    return 0
  }
  return restartInPlace({ env, ctx, current, layer })
}

/** `loadout restart` (#445): the same in-place restart on the same loadout, conversation kept. */
COMMANDS.restart = ({ opts, ctx }) => {
  if (opts.loadout) throw new Error('usage: loadout restart (no arguments: the same loadout; `loadout add <layer>` adds one)')
  const env = ctx.env ?? process.env
  return restartInPlace({ env, ctx, current: env.FLEET_LOADOUT || 'base', layer: null })
}

function restartInPlace({ env, ctx, current, layer }) {
  const herdr = ctx.herdr ?? herdrDefault
  const pane = env.HERDR_PANE_ID || null
  const session = sessionOfEnv(env)
  // #476: this pane's own record first (the SessionStart hook writes Claude Code's own session id); then the
  // environment. Never Herdr's guess: it can name another session in the same folder, and resuming that one puts two
  // panes on one conversation.
  const recorded = (ctx.sessionForPane ?? ((p, o) => sessionForPane(p, { ...o, env, ...(ctx.home ? { home: ctx.home } : {}) })))(pane, { harness: session.harness })
  const id = recorded ?? session.id
  // #449: a coordinator comes back as coordinator@<place>, never under a task name it inherited; anyone else keeps
  // the task it was spawned with, never a name read back from Herdr (#445)
  const coordinator = isCoordinatorSession(env, { home: ctx.home, seats: ctx.seats })
  const name = coordinator ? null : env.FLEET_AGENT_NAME || null
  const role = coordinator ? 'coordinator' : env.FLEET_ROLE || null
  const who = selfAddress({ coordinator, task: name, cwd: ctx.cwd ?? process.cwd(), env, ...(ctx.home ? { home: ctx.home } : {}), run: (cmd, args) => herdr(args), live: ctx.liveAgents })
  if (!id) throw new Error("can't tell this session's id (CLAUDE_CODE_SESSION_ID / CODEX_THREAD_ID unset), so it can't be resumed; ask the person to restart you")
  // #450: the restart reads the account choice when it runs; say which it will be now
  const la = session.harness === 'claude' && env.FLEET_ACCOUNT !== 'keep' ? (ctx.launchAccount ?? launchAccount)({ env, home: ctx.home }) : null
  const acct = la ? ` on account ${la.to.id}${la.changed ? ` (the account choice; this session runs on ${la.from.id}, so it continues in a copy with a new session id)` : ''}` : ''
  const p = planAdd({ current, layer, id, harness: session.harness, name, role, coordinator: env.FLEET_COORDINATOR || null, bin: ctx.bin })
  if (!pane) {
    ctx.out(`Not inside Herdr, so this session can't restart itself. Ask the person to exit this session and run:\n  ${p.command}`)
    return 3
  }
  const file = (ctx.writePlan ?? writePlanFile)({ pane, command: p.command, loadout: p.loadout })
  ;(ctx.detach ?? detach)(file, env)
  ctx.out(`Restarting on ${p.loadout}${acct} when this turn ends: the session exits and comes back in this pane${who ? ` as ${who}` : ''} with the conversation kept. End your turn now; the first prompt after the restart says ${layer ? 'what was added' : 'it restarted'}.`)
  return 0
}

// ---------- account (#450) ----------

/**
 * `loadout account [<id>] [--no-restart]`: list the Claude accounts (accounts.json) with each group's choice and the
 * live sessions on each; with an id, choose it for its group, then restart every live Claude session in this repo
 * (all its trees) that runs on another account of that group: in place, conversation kept (a copy, new session id:
 * Claude Code continues another account's session only so), the caller last.
 * ctx: { env, home, cwd, liveAgents() → agents|null, writePlan(plan) → file, detachBatch(file, env) }.
 */
COMMANDS.account = ({ opts, ctx }) => {
  const env = ctx.env ?? process.env
  const home = ctx.home ?? env.HOME
  const cfg = accountsConfig(env, home)
  if (!cfg.configured) {
    ctx.out('No accounts.json yet, so there is one account and nothing to choose. `/fleet:usage` setup writes it (usage/setup.mjs apply).')
    return opts.loadout ? 2 : 0
  }
  const all = (ctx.liveAgents ?? (() => liveAgents({ env })))() ?? []
  const cwd = ctx.cwd ?? process.cwd()
  const repo = gitInfo(cwd).repo
  const claudes = all.filter((a) => a.harness === 'claude' && a.session)
  const acctOf = (a) => (a.configDir ? accountOfDir(cfg, a.configDir, home) : null)
  const label = (a) => (ctx.liveAgents ? null : addressOf(a, all, { env })) ?? `${a.role === 'coordinator' ? 'coordinator' : (a.task ?? a.name ?? 'agent')}@${a.branch ?? a.label ?? '?'}`
  if (!opts.loadout) {
    const lines = []
    const groups = [...new Set(cfg.accounts.map(groupOf))]
    for (const g of groups) {
      const ch = readChoice(cfg, g, { env, home })
      lines.push(`group ${g}: choice ${ch.id ?? 'none (launches keep the account their shell has)'}${ch.unknown ? ` (the file names "${ch.unknown}", no account here)` : ''} · ${ch.via}`)
      for (const a of cfg.accounts.filter((x) => groupOf(x) === g)) {
        const on = claudes.filter((x) => acctOf(x)?.id === a.id).map(label)
        lines.push(`  ${a.id}${a.label ? ` [${a.label}]` : ''}  ${accountName(a, home).replace(/^\S+ /, '')}${a.id === ch.id ? '  <- chosen' : ''}  ·  live: ${on.join(', ') || 'none'}`)
      }
    }
    const unknown = claudes.filter((x) => !acctOf(x)).map(label)
    if (unknown.length) lines.push(`account not known (started before fleet 0.43.0, or a config dir accounts.json lacks): ${unknown.join(', ')}`)
    lines.push('choose one: loadout account <id> (restarts this repo\'s live sessions on it, conversation kept)')
    ctx.out(lines.join('\n'))
    return 0
  }
  const target = cfg.accounts.find((a) => a.id === opts.loadout)
  if (!target) throw new Error(`unknown account "${opts.loadout}" (accounts.json has: ${cfg.accounts.map((a) => a.id).join(', ')})`)
  const file = writeChoice(cfg, target, { env, home })
  const out = [`account choice for group ${groupOf(target)}: ${target.id} (written to ${file}); every launch and restart from now on reads it`]
  if (opts.flags.has('no-restart')) {
    ctx.out([...out, '--no-restart: live sessions stay where they are'].join('\n'))
    return 0
  }
  const mine = env.HERDR_PANE_ID || null
  const here = claudes.filter((a) => a.repo && a.repo === repo)
  const move = here.filter((a) => {
    const now = acctOf(a)
    return now && groupOf(now) === groupOf(target) && now.id !== target.id
  })
  const unknown = here.filter((a) => !acctOf(a))
  const plans = move.map((a) => ({ pane: a.pane, command: planFor(a, target, ctx).command, who: label(a), self: a.pane === mine }))
  const others = plans.filter((x) => !x.self)
  const self = plans.find((x) => x.self) ?? null
  if (!plans.length) out.push(`no live session in ${repo ?? 'this repo'} runs on another ${groupOf(target)} account; nothing to restart`)
  else {
    const batch = (ctx.writePlan ?? writePlanFile)({ batch: [...others, ...(self ? [self] : [])].map(({ pane, command }) => ({ pane, command })), selfLast: Boolean(self) })
    ;(ctx.detachBatch ?? detachBatch)(batch, env)
    out.push(`restarting on ${target.id}, each when it is idle, conversation kept (a copy with a new session id): ${others.map((x) => x.who).join(', ') || 'no other session'}${self ? `; this session (${self.who}) last, after the others: end your turn now` : ''}`)
  }
  if (unknown.length) out.push(`left alone, account not known (started before fleet 0.43.0): ${unknown.map(label).join(', ')}; restart those by hand (\`loadout restart\` in each)`)
  ctx.out(out.join('\n'))
  return 0
}

/** The restart command for another live session (#450): same loadout, role, task and coordinator, on `target`. */
function planFor(a, target, ctx) {
  const coordinator = a.role === 'coordinator'
  return planAdd({
    current: a.loadout || 'base',
    layer: null,
    id: a.session,
    harness: 'claude',
    name: coordinator ? null : (a.task ?? null),
    role: coordinator ? 'coordinator' : a.role === 'worker' ? 'worker' : null,
    coordinator: a.rec?.coordinator ?? null,
    bin: ctx.bin,
    account: target.id,
  })
}

function writePlanFile(plan) {
  const dir = mkdtempSync(join(tmpdir(), 'loadout-add-'))
  const file = join(dir, 'plan.json')
  writeFileSync(file, JSON.stringify(plan))
  return file
}

// ---------- inventory / measure ----------

COMMANDS.inventory = ({ opts, ctx }) => {
  const inv = (ctx.inventory ?? inventory)({ cwd: ctx.cwd ?? process.cwd(), home: ctx.home, refresh: opts.flags.has('refresh') })
  if (opts.flags.has('json')) ctx.out(JSON.stringify(inv, null, 2))
  else
    ctx.out(
      [
        `claude ${inv.version} (${inv.cached ? 'cached' : 'probed'} ${inv.at})`,
        `plugins: ${inv.plugins.map((p) => p.id).join(', ')}`,
        `installed: ${(inv.installed ?? []).map((p) => p.id).join(', ') || '—'}`,
        `skills (${inv.skills.length}): ${inv.skills.join(', ')}`,
        `mcp: ${inv.mcp.map((m) => `${m.name} [${m.source}/${m.status}]`).join(', ') || '—'}`,
        `tools (${inv.tools.length}): ${inv.tools.join(', ')}`,
      ].join('\n'),
    )
  return 0
}

const fmtK = (n) => (n == null ? '?' : `${(n / 1000).toFixed(1)}k`)

COMMANDS.measure = ({ opts, positional, ctx }) => {
  if (opts.flags.has('report')) {
    const cwd = ctx.cwd ?? process.cwd()
    const rows = readMetrics(join(treeRoot(cwd) ?? cwd, METRICS_FILE))
    const budget = resolveLoadout(loadLayers(ctx), sessionOf({ ...opts, loadout: 'base' })).budgets?.base
    const r = report(rows, { budget, loadouts: [opts.loadout, ...positional].filter(Boolean) })
    ctx.out(r.lines.join('\n'))
    return r.flagged ? 1 : 0
  }
  const names = [opts.loadout, ...positional].filter(Boolean)
  if (!names.length) names.push('base')
  const cwd = ctx.cwd ?? process.cwd()
  const run = ctx.run
  const lines = []
  let bad = 0
  for (const name of names) {
    const c = compileFor(ctx, { ...opts, loadout: name })
    if (c.errors.length) {
      lines.push(`${name}: error: ${c.errors.join('; ')}`)
      bad++
      continue
    }
    const base = { date: new Date().toISOString(), harness: 'claude', loadout: c.r.name, tree: basename(treeRoot(cwd) ?? cwd) }
    const comp = compositionProbe(c.args, { cwd, run })
    const rows = [
      { ...base, version: comp.version, kind: 'composition', tokens: comp.contextTotal, rows: comp.rows, skills: comp.skills.length, plugins: comp.plugins.length, mcp: comp.mcp.length, tools: comp.tools.length, mcpTools: comp.mcpTools },
    ]
    const own = comp.plugins.filter((p) => !p.id?.endsWith('@builtin')).length
    let text = `${c.r.name}: /context ${fmtK(comp.contextTotal)} · ${comp.skills.length} skills, ${own} plugins, ${comp.mcp.length} servers, ${comp.tools.length} tools`
    if (opts.flags.has('real')) {
      const model = opts.model ?? REAL_MODEL
      const t = realTurn(c.args, { cwd, model, run })
      rows.push({ ...base, version: comp.version, kind: 'real', model, tokens: t.total, input: t.input, cacheWrite: t.cacheWrite, cacheRead: t.cacheRead, cost: t.cost })
      text += ` · real ${fmtK(t.total)}`
      const budget = c.r.main === 'base' && !c.r.addons.length ? c.r.budgets.base : undefined
      if (budget && t.total > budget) {
        text += ` (over the base budget ${fmtK(budget)})`
        bad++
      }
    }
    if (!opts.flags.has('no-log')) for (const row of rows) logMetric(row, { cwd })
    lines.push(text)
  }
  ctx.out(lines.join('\n'))
  return bad ? 1 : 0
}

// ---------- sync codex ----------

/**
 * One Codex profile per loadout, compiled from the base, user and repo layers (tree and session patches go on at
 * launch as `-c`). Prints every file it would write, with its content, before writing anything; `--write` then
 * writes the changed ones. Agents can't write there (guard); the person runs `--write`.
 */
COMMANDS.sync = ({ opts, positional, ctx }) => {
  if (opts.loadout !== 'codex') throw new Error('usage: loadout sync codex [loadout…] [--write]')
  const loaded = loadLayers(ctx)
  const all = ['base', ...loaded.defs.keys()]
  const names = positional.length ? positional : all
  for (const n of names) if (!all.includes(n)) throw new Error(`unknown loadout "${n}" (one name each; add-ons stack at launch)`)
  const cwd = ctx.cwd ?? process.cwd()
  const home = ctx.codexHome ?? codexHome()
  const inv = (ctx.codexInventory ?? codexInventory)({ cwd: treeRoot(cwd) ?? cwd, home })
  const read = ctx.readFile ?? ((f) => readFileSync(f, 'utf8'))
  const write = ctx.writeFile ?? ((f, s) => writeFileSync(f, s))
  const lines = [`Codex ${inv.version}, CODEX_HOME ${home}: ${inv.plugins.length} plugins, ${inv.skills.length} skills, ${inv.mcp.length} servers`]
  const changed = []
  let bad = 0
  for (const n of names) {
    const r = resolveLoadout(withoutTree(loaded), { loadout: n, literal: true })
    const st = codexState(r, inv)
    const file = profilePath(home, n)
    if (st.errors.length) {
      lines.push(`${file}: not written: ${[...new Set(st.errors)].join('; ')}`)
      bad++
      continue
    }
    const text = profileToml(n, st)
    let now = null
    try {
      now = read(file)
    } catch {}
    const status = now === null ? 'new' : now === text ? 'unchanged' : 'changed'
    const on = (o) => Object.keys(o).filter((k) => o[k] === true || o[k]?.enabled === true).length
    lines.push(`${file}: ${status} (plugins on ${on(st.plugins)}/${inv.plugins.length}, skills on ${on(st.skills)}/${inv.skills.length}, servers on ${on(st.mcp)}/${Object.keys(st.mcp).length})`)
    for (const w of new Set(st.warnings)) lines.push(`  warning: ${w}`)
    if (status !== 'unchanged') {
      changed.push({ file, text })
      lines.push(...text.trimEnd().split('\n').map((l) => `  | ${l}`))
    }
  }
  if (!positional.length) for (const o of existingProfiles(home)) if (!all.includes(o)) lines.push(`${profilePath(home, o)}: no loadout "${o}" here; left alone`)
  if (!changed.length) lines.push('nothing to write')
  else if (opts.flags.has('write')) {
    for (const c of changed) write(c.file, c.text)
    lines.push(`wrote ${changed.length} file(s)`)
  } else lines.push(`nothing written: run \`loadout sync codex${positional.length ? ` ${positional.join(' ')}` : ''} --write\` to write the ${changed.length} file(s) above`)
  ctx.out(lines.join('\n'))
  return bad ? 1 : 0
}

// ---------- setup ----------

COMMANDS.setup = setup

/**
 * The MCP server names each loadout loads (a note per loadout), and plugin servers the allow-list can't carry (#360).
 */
export function doctorMcp(loaded, inv, { mcpJson = null, env = process.env } = {}) {
  const warnings = []
  const notes = []
  const misses = new Map() // catalog name → { names, loadouts }
  const listed = new Set()
  const blocked = new Map() // plugin:<plugin>:<server> → { why, loadouts }
  for (const n of ['base', ...loaded.defs.keys()]) {
    const r = resolveLoadout(loaded, { loadout: n, literal: true })
    if (r.errors.length) continue
    const c = compileClaude(r, inv, { mcpJson, env })
    const list = c.mcpServers ?? []
    // a plugin server the allow-list can't carry (#360): its tools are listed, but the session never starts it
    for (const w of c.warnings) {
      const m = /^mcp (plugin:[^:]+:\S+): (.+); it stays blocked$/.exec(w)
      if (!m) continue
      const b = blocked.get(m[1]) ?? { why: m[2], loadouts: [] }
      b.loadouts.push(n)
      blocked.set(m[1], b)
    }
    for (const x of list) listed.add(x)
    notes.push(`mcp ${n}: ${list.join(', ') || 'none'}`)
    for (const i of r.items.mcp) {
      const entry = r.catalog.mcp[i.name]
      if (!i.on || !entry?.match || inventoryServer(i.name, entry, inv)) continue
      const m = misses.get(i.name) ?? { names: catalogServerNames(i.name, entry, inv), loadouts: [] }
      m.loadouts.push(n)
      misses.set(i.name, m)
    }
  }
  const unlisted = inv.mcp.filter((m) => m.source !== 'plugin' && !String(m.name).startsWith('plugin:') && !listed.has(toolForm(m.name))).map((m) => m.name)
  for (const [name, { names, loadouts }] of misses)
    warnings.push(
      `mcp "${name}" (${loadouts.join(', ')}): no server on this path matches it (guessed: ${names.join(', ')}); set "server" (or match.name) in its catalog entry to the real name${unlisted.length ? ` (servers no loadout lists: ${unlisted.join(', ')})` : ''}`,
    )
  for (const [name, { why, loadouts }] of blocked)
    warnings.push(`mcp ${name} (${loadouts.join(', ')}): blocked, ${why}; sessions launched with a loadout won't start it (set the variable, or give it a default: \${VAR:-value})`)
  return { warnings, notes }
}

/** Inventory checks for doctor (cached inventory only; doctor never probes). */
export function doctorInventory(loaded, inv, { mcpJson = null } = {}) {
  const errors = []
  const warnings = []
  const notes = []
  if (!inv) return { errors, warnings, notes: ['inventory: none cached; run `loadout inventory` for the inventory checks'] }
  if (inv.stale) warnings.push(`inventory: ${inv.stale}; the next launch probes again (or run \`loadout inventory --refresh\`)`)
  const patterns = { plugins: [], skills: [], mcp: [] }
  // skill names the user layer gives are shared by every tree: one this tree lacks is a note, not a warning (#312)
  const userSkills = new Set()
  const collect = (patch, user = false) => {
    for (const key of ['add', 'trim', 'never', 'floor'])
      for (const [kind, items] of Object.entries(patch?.[key] ?? {}))
        if (patterns[kind] && Array.isArray(items))
          for (const x of items) {
            const name = String(x).split('=')[0]
            if (user && kind === 'skills') userSkills.add(name)
            else patterns[kind].push(name)
          }
  }
  for (const [layer, l] of Object.entries(loaded.layers)) {
    collect(l, layer === 'user')
    collect(l.always, layer === 'user')
  }
  for (const { def } of loaded.defs.values()) collect(def)
  const catalog = { plugins: {}, mcp: {} }
  for (const l of ['base', 'user', 'repo']) {
    Object.assign(catalog.plugins, loaded.layers[l].catalog?.plugins ?? {})
    Object.assign(catalog.mcp, loaded.layers[l].catalog?.mcp ?? {})
  }
  const plugins = new Map()
  for (const p of [...(inv.installed ?? []), ...inv.plugins]) if (p.id && pluginOrigin(p.id) !== 'built-in') plugins.set(p.id, p)
  const pluginNames = new Set([...plugins.values()].map((p) => p.name))
  const mentioned = (kind, name) => patterns[kind].some((p) => matches(p, name)) || (kind === 'skills' && [...userSkills].some((p) => matches(p, name)))
  const own = inv.skills.filter((s) => !(s.includes(':') && pluginNames.has(s.split(':')[0])))
  const unSkills = own.filter((s) => !mentioned('skills', s))
  const viaCatalog = (p) => Object.entries(catalog.plugins).some(([n, id]) => id === p.id && mentioned('plugins', n))
  const unPlugins = [...plugins.values()].filter((p) => !mentioned('plugins', p.name) && !mentioned('plugins', p.id) && !viaCatalog(p))
  // A catalog entry that matches by URL or command (a connector such as Slack) is tied to its inventory server the way
  // the compiler ties it (inventoryServer), not only by match.name or mcpJson.
  const classified = new Set(Object.entries(catalog.mcp).map(([k, e]) => inventoryServer(k, e, inv)).filter(Boolean))
  const unServers = inv.mcp.filter((m) => m.source !== 'plugin' && m.status !== 'disabled' && !classified.has(m.name) && !Object.values(catalog.mcp).some((e) => e?.match?.name === m.name || e?.mcpJson === m.name))
  if (unSkills.length) notes.push(`unclassified skills (off in every loadout until one adds them): ${unSkills.join(', ')}`)
  if (unPlugins.length) notes.push(`unclassified plugins (off unless added): ${unPlugins.map((p) => (pluginOrigin(p.id) === 'account-synced' ? `${p.id} (account-synced)` : p.id)).join(', ')}`)
  const always = alwaysOnLine(inv)
  if (always) notes.push(always)
  if (unServers.length) notes.push(`unclassified servers (blocked unless a catalog entry matches them): ${unServers.map((m) => m.name).join(', ')}`)
  const missingSkill = (s) => !s.includes('*') && !(s.includes(':') && pluginNames.has(s.split(':')[0])) && !inv.skills.includes(s)
  for (const s of new Set(patterns.skills)) if (missingSkill(s)) warnings.push(`skill "${s}" matches no skill on this path`)
  const userOnly = [...userSkills].filter((s) => !patterns.skills.includes(s) && missingSkill(s))
  if (userOnly.length) notes.push(`not in this tree (user layer, no warning): ${userOnly.join(', ')}`)
  for (const p of new Set(patterns.plugins)) {
    const id = catalog.plugins[p] ?? (p.includes('@') ? p : null)
    if (!p.includes('*') && !(id ? plugins.has(id) : pluginNames.has(p))) warnings.push(`plugin "${p}" is not installed`)
  }
  for (const [n, e] of Object.entries(catalog.mcp)) {
    const name = e?.match?.name
    const server = name && inv.mcp.find((m) => m.name === name)
    if (server?.status === 'disabled') warnings.push(`mcp "${n}" (${name}) is switched off for this path; a loadout can't turn it back on`)
  }
  errors.push(...connectorErrors(loaded, inv))
  const mcp = doctorMcp(loaded, inv, { mcpJson })
  warnings.push(...mcp.warnings)
  notes.push(...mcp.notes)
  notes.push(`inventory: claude ${inv.version}, ${inv.at}`)
  return { errors, warnings, notes }
}

/**
 * Each command's usage, from this file's header (#449): the `loadout <cmd> …` line and its continuation lines.
 * @returns {Map<string, string>}
 */
export function usageTexts(src = readFileSync(fileURLToPath(import.meta.url), 'utf8')) {
  const head = /\/\*\*([\s\S]*?)\*\//.exec(src)?.[1] ?? ''
  const map = new Map()
  let cur = null
  for (const raw of head.split('\n')) {
    const line = raw.replace(/^ \* ?/, '')
    const m = /^ {2}loadout ([a-z]+)\b/.exec(line)
    if (m) {
      cur = m[1]
      map.set(cur, [...(map.get(cur) ? [map.get(cur)] : []), line.trimEnd()].join('\n'))
    } else if (cur && /^ {10,}\S/.test(line)) map.set(cur, `${map.get(cur)}\n${line.trimEnd()}`)
    else cur = null
  }
  return map
}

COMMANDS.help = ({ opts, ctx }) => {
  const one = opts?.loadout && usageTexts().get(opts.loadout)
  if (one) ctx.out(`usage:\n${one}`)
  else ctx.out(`usage: loadout <${Object.keys(COMMANDS).filter((c) => c !== 'help').join('|')}> [name] [options] (README § Loadouts); loadout <command> --help for one`)
  return 0
}

export async function main(argv, ctx = {}) {
  ctx = { out: (s) => process.stdout.write(`${s}\n`), err: (s) => process.stderr.write(`${s}\n`), ...ctx }
  let parsed
  try {
    parsed = parseArgs(argv)
  } catch (e) {
    ctx.err(`loadout: ${e.message}`)
    return 2
  }
  if (parsed.opts.cwd) ctx.cwd = parsed.opts.cwd
  ctx.doctorInventory ??= (loaded) => doctorInventory(loaded, cachedInventory({ cwd: ctx.cwd ?? process.cwd(), home: ctx.home }), { mcpJson: ctx.readMcpJson() })
  ctx.readMcpJson ??= () => {
    const root = treeRoot(ctx.cwd ?? process.cwd())
    try {
      return root ? JSON.parse(readFileSync(join(root, '.mcp.json'), 'utf8')) : null
    } catch {
      return null
    }
  }
  // #449: --help / -h is help only, for every command (`loadout restart --help` once restarted for real)
  if (parsed.opts.flags.has('help') || parsed.cmd === '-h') {
    const text = usageTexts().get(parsed.cmd)
    if (text) ctx.out(`usage:\n${text}`)
    else COMMANDS.help({ opts: {}, ctx })
    return 0
  }
  const cmd = COMMANDS[parsed.cmd]
  if (!cmd) {
    ctx.err(`loadout: unknown command "${parsed.cmd}"`)
    COMMANDS.help({ ctx: { ...ctx, out: ctx.err } })
    return 2
  }
  try {
    return await cmd({ ...parsed, ctx })
  } catch (e) {
    ctx.err(`loadout: ${e.message}`)
    return 1
  }
}

if (isMain(import.meta.url)) process.exitCode = await main(process.argv.slice(2))
