#!/usr/bin/env node
/**
 * loadout — resolve, inspect and launch fleet loadouts (README § Loadouts).
 *
 *   loadout show [name] [--role R] [--add kind:x] [--trim kind:x] [--why] [--json]
 *   loadout list [--brief]                 one line per loadout a coordinator can start (≤0.3k tokens)
 *   loadout doctor                         config errors, names that match nothing, unclassified inventory
 *
 * `name` is `<loadout>[+<add-on>…]`; `+browser` alone keeps the default loadout and adds browser.
 * Nothing here writes a settings or config file.
 */
import { pathToFileURL } from 'node:url'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { catalogLines, KINDS, loadLayers, resolveLoadout, treeRoot } from './loadout-resolve.mjs'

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
    else if (a.startsWith('--')) opts.flags.add(a.slice(2))
    else positional.push(a)
  }
  const [cmd = 'help', ...more] = positional
  if (more[0] && !opts.loadout) opts.loadout = more.shift()
  return { cmd, opts, positional: more, rest }
}

export function sessionOf(opts) {
  return { loadout: opts.loadout, role: opts.role ?? process.env.FLEET_ROLE, add: opts.add, trim: opts.trim }
}

// ---------- show ----------

export function showText(r, { why = false } = {}) {
  const lines = [`loadout ${r.name} (chosen by ${r.chosenBy}${r.role ? `; role ${r.role}` : ''})`]
  if (r.chain.length) lines.push(`chain: ${['base', ...r.chain].join(' → ')}`)
  for (const kind of KINDS) {
    const on = r.items[kind].filter((i) => i.on)
    const off = r.items[kind].filter((i) => !i.on)
    const fmt = (i) => `${i.name}${i.mode && i.mode !== 'on' ? `=${i.mode}` : ''}${why ? ` (${i.by})` : ''}`
    let text = on.map(fmt).join(', ') || '—'
    if (off.length && (why || on.some((i) => i.name.includes('*')))) text += `; off: ${off.map(fmt).join(', ')}`
    lines.push(`${kind}: ${text}`)
  }
  lines.push(`browser: ${r.browser.value ? 'on' : 'off'}${why ? ` (${r.browser.by})` : ''} · memory: ${r.memory.value}${why ? ` (${r.memory.by})` : ''}`)
  const env = Object.entries(r.env)
  if (env.length) lines.push(`env: ${env.map(([k, v]) => `${k}=${v.value}${why ? ` (${v.by})` : ''}`).join(', ')}`)
  if (r.spawn.length) lines.push(`may start: ${r.spawn.join(', ')}`)
  for (const w of r.warnings) lines.push(`warning: ${w}`)
  for (const e of r.errors) lines.push(`error: ${e}`)
  return lines.join('\n')
}

COMMANDS.show = ({ opts, ctx }) => {
  const r = resolveLoadout(loadLayers(ctx), sessionOf(opts))
  if (opts.flags.has('json')) {
    const { ops, ...rest } = r
    ctx.out(JSON.stringify(rest, null, 2))
  } else ctx.out(showText(r, { why: opts.flags.has('why') }))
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
  for (const [name, { def }] of loaded.defs)
    for (const s of def.spawn ?? []) if (!known(s)) warnings.add(`loadout ${name}: spawn names unknown loadout "${s}"`)
  // Resolve every loadout once: errors and warnings in any of them show up here.
  for (const n of names) {
    const r = resolveLoadout(loaded, { loadout: n })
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

COMMANDS.doctor = ({ ctx }) => {
  const loaded = loadLayers(ctx)
  const { errors, warnings } = doctorConfig(loaded, { mcpJson: ctx.readMcpJson?.() ?? null })
  const extra = ctx.doctorInventory?.(loaded) ?? { errors: [], warnings: [], notes: [] }
  const lines = [
    `layers: ${['base', 'user', 'repo', 'tree'].map((l) => `${l} ${loaded.files[l] ? 'yes' : '—'}`).join(', ')}`,
    `loadouts: ${['base', ...loaded.defs.keys()].join(', ')}`,
    ...[...errors, ...extra.errors].map((e) => `error: ${e}`),
    ...[...warnings, ...extra.warnings].map((w) => `warning: ${w}`),
    ...(extra.notes ?? []),
  ]
  if (!errors.length && !extra.errors.length) lines.push('ok: every loadout resolves')
  ctx.out(lines.join('\n'))
  return errors.length + extra.errors.length ? 1 : 0
}

COMMANDS.help = ({ ctx }) => {
  ctx.out(`usage: loadout <${Object.keys(COMMANDS).filter((c) => c !== 'help').join('|')}> [name] [options] (README § Loadouts)`)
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
  ctx.readMcpJson ??= () => {
    const root = treeRoot(ctx.cwd ?? process.cwd())
    try {
      return root ? JSON.parse(readFileSync(join(root, '.mcp.json'), 'utf8')) : null
    } catch {
      return null
    }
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

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) process.exitCode = await main(process.argv.slice(2))
