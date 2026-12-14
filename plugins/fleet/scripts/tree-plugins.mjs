#!/usr/bin/env node
/**
 * tree-plugins — install the account's base plugins at local scope in one tree (#350). `herdr-wt` runs it before a new
 * tree's first agent starts, so the tree's sessions get their loadout (the launcher applies where fleet is installed).
 *
 *   tree-plugins.mjs --cwd <tree> [--dry-run]
 *
 * Which plugins: the base loadout's `floor` plus the user layer's `always` for the calling account, as the loadout
 * resolver gives them (no names are written here). Which ids: a catalog entry or an `@` in the name, else the first
 * marketplace in the repo's `guard.pluginMarketplaces` (fleet.config.json) that lists the plugin. A plugin from any
 * other marketplace is skipped with one line; no `guard.pluginMarketplaces` installs nothing.
 *
 * How: `claude plugin list --json` for this tree's local records, then from the tree's folder, per plugin that is not
 * already there at the marketplace's current version: `claude plugin uninstall <id> --scope local --keep-data` (only
 * when the tree has a record) and `claude plugin install <id> --scope local`. Never `plugin update --scope local` (it
 * was seen updating another tree's record), never `-y` (a plugin that installs by running a command needs a person),
 * never a config-folder variable: `claude` acts for whatever account the calling session is on.
 *
 * Every failure is one stderr line and the next plugin goes on; the exit code is 0 unless the arguments are wrong.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { findRepoConfig } from './lib/config.mjs'
import { loadLayers, resolveLoadout, treeRoot } from './loadout-resolve.mjs'

const say = (s) => process.stderr.write(`herdr-wt: plugins: ${s}\n`)

const readJson = (file) => {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

const real = (p) => {
  try {
    return realpathSync(p)
  } catch {
    return resolve(p)
  }
}

/** Run `claude <args>` in `cwd`; the account is the caller's (no config-dir variable is set or changed). */
export function runClaude(args, { cwd, timeout = 180000 } = {}) {
  const r = spawnSync('claude', args, { cwd, encoding: 'utf8', timeout })
  return { ok: r.status === 0, stdout: r.stdout ?? '', stderr: r.stderr ?? '', error: r.error?.message ?? null }
}

/** The repo's `guard.pluginMarketplaces`, or null when the repo lists none. */
export function allowedMarketplaces(tree) {
  const file = findRepoConfig(tree)
  const list = file ? readJson(file)?.guard?.pluginMarketplaces : null
  return Array.isArray(list) ? list.filter((m) => typeof m === 'string' && m) : null
}

/** The base plugins for this account: base floor + user `always`, on in the resolved base loadout. */
export function basePlugins(tree, { home, env } = {}) {
  const r = resolveLoadout(loadLayers({ cwd: tree, ...(home ? { home } : {}), ...(env ? { env, configDir: env.CLAUDE_CONFIG_DIR } : {}) }), { loadout: 'base', add: [], trim: [] })
  const names = r.items.plugins.filter((i) => i.on && (i.by === 'base floor' || i.by === 'user always') && !i.name.includes('*')).map((i) => i.name)
  return { names: [...new Set(names)], catalog: r.catalog.plugins, errors: r.errors }
}

/** { name → { plugins: Map(name → version|null) } } for each marketplace `claude plugin marketplace list --json` gives. */
export function marketplaces(run) {
  const res = run(['plugin', 'marketplace', 'list', '--json'])
  let list = null
  try {
    list = JSON.parse(res.stdout)
  } catch {}
  if (!res.ok || !Array.isArray(list)) return { error: `could not list marketplaces${res.stderr ? ` (${res.stderr.trim().split('\n').pop()})` : ''}`, byName: new Map() }
  const byName = new Map()
  for (const m of list) {
    if (!m?.name) continue
    const plugins = new Map()
    const root = m.installLocation
    const manifest = root ? readJson(join(root, '.claude-plugin', 'marketplace.json')) : null
    for (const p of Array.isArray(manifest?.plugins) ? manifest.plugins : []) {
      if (!p?.name) continue
      let version = typeof p.version === 'string' ? p.version : null
      if (!version && typeof p.source === 'string') version = readJson(join(root, p.source, '.claude-plugin', 'plugin.json'))?.version ?? readJson(join(root, p.source, 'plugin.json'))?.version ?? null
      plugins.set(p.name, version)
    }
    byName.set(m.name, { plugins })
  }
  return { error: null, byName }
}

/** name → { id, version } | { skip: reason }. */
export function pickId(name, { catalog, allowed, markets }) {
  const fixed = catalog[name] ?? (name.includes('@') ? name : null)
  if (fixed) {
    const [plugin, market] = fixed.split('@')
    if (!allowed.includes(market)) return { skip: `${fixed}: marketplace ${market} is not in guard.pluginMarketplaces; skipped` }
    return { id: fixed, version: markets.get(market)?.plugins.get(plugin) ?? null }
  }
  for (const m of allowed) if (markets.get(m)?.plugins.has(name)) return { id: `${name}@${m}`, version: markets.get(m).plugins.get(name) }
  const elsewhere = [...markets].find(([, v]) => v.plugins.has(name))?.[0]
  return { skip: elsewhere ? `${name}@${elsewhere}: marketplace ${elsewhere} is not in guard.pluginMarketplaces; skipped` : `${name}: in no listed marketplace; skipped` }
}

/** This tree's local-scope records, id → version. */
export function localRecords(tree, run) {
  const res = run(['plugin', 'list', '--json'])
  let list = null
  try {
    list = JSON.parse(res.stdout)
  } catch {}
  if (!res.ok || !Array.isArray(list)) return { error: 'could not read the install records; installing without the check', records: new Map() }
  const here = real(tree)
  const records = new Map()
  for (const e of list) if (e?.scope === 'local' && e.projectPath && real(e.projectPath) === here) records.set(e.id, e.version ?? null)
  return { error: null, records }
}

const lastLine = (r) => (r.error ?? (r.stderr.trim() || r.stdout.trim()).split('\n').pop()) || 'no output'

/** Install the base plugins in `tree`. @returns {{ installed: string[], current: string[], skipped: string[], failed: string[] }} */
export function installBase(tree, { run = runClaude, home, env, dryRun = false, log = say } = {}) {
  const out = { installed: [], current: [], skipped: [], failed: [] }
  const root = treeRoot(tree) ?? resolve(tree)
  const allowed = allowedMarketplaces(root)
  if (!allowed?.length) {
    log('no guard.pluginMarketplaces in this repo\'s fleet.config.json; installing nothing')
    return out
  }
  const base = basePlugins(root, { home, env })
  for (const e of base.errors) log(`loadout error: ${e}`)
  if (!base.names.length) {
    log('the base loadout names no plugins; installing nothing')
    return out
  }
  const inTree = (args) => run(args, { cwd: root })
  const markets = marketplaces(inTree)
  if (markets.error) log(markets.error)
  const recs = localRecords(root, inTree)
  if (recs.error) log(recs.error)
  for (const name of base.names) {
    const pick = pickId(name, { catalog: base.catalog, allowed, markets: markets.byName })
    if (pick.skip) {
      log(pick.skip)
      out.skipped.push(name)
      continue
    }
    const { id, version } = pick
    const had = recs.records.has(id)
    if (had && version && recs.records.get(id) === version) {
      out.current.push(id)
      continue
    }
    if (dryRun) {
      log(`would ${had ? 'reinstall' : 'install'} ${id}${version ? ` ${version}` : ''}`)
      continue
    }
    if (had) {
      const u = inTree(['plugin', 'uninstall', id, '--scope', 'local', '--keep-data'])
      if (!u.ok) log(`uninstall ${id} failed (${lastLine(u)}); installing anyway`)
    }
    const i = inTree(['plugin', 'install', id, '--scope', 'local'])
    if (i.ok) out.installed.push(id)
    else {
      log(`install ${id} failed (${lastLine(i)}); the tree is created without it`)
      out.failed.push(id)
    }
  }
  const parts = [
    out.installed.length && `installed ${out.installed.join(', ')}`,
    out.current.length && `already current ${out.current.join(', ')}`,
    out.failed.length && `failed ${out.failed.join(', ')}`,
  ].filter(Boolean)
  if (parts.length) log(`${parts.join('; ')} (local scope, ${root})`)
  return out
}

export function main(argv) {
  let cwd = null
  let dryRun = false
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--cwd' && argv[i + 1]) cwd = argv[++i]
    else if (argv[i] === '--dry-run') dryRun = true
    else {
      process.stderr.write('usage: tree-plugins.mjs --cwd <tree> [--dry-run]\n')
      return 2
    }
  }
  if (!cwd || !existsSync(cwd)) {
    process.stderr.write('tree-plugins: --cwd <tree> must be an existing folder\n')
    return 2
  }
  try {
    installBase(cwd, { dryRun })
  } catch (e) {
    say(`step failed (${e.message}); the tree is created without its plugins`)
  }
  return 0
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main(process.argv.slice(2))
