/**
 * loadout now (#383): what this session loaded and what can be added, from the launch record in its environment and
 * the same resolver `show` and `list` use. No model work, no probe: an agent runs it and shows the output, instead of
 * reading the environment itself or guessing from the tools it sees.
 *
 * The launch record is the env `loadout exec` sets (loadout-compile.mjs): FLEET_LOADOUT (the name), FLEET_LOADOUT_BY
 * (which layer chose it), FLEET_LOADOUT_SIG (a fingerprint of what it resolved to), FLEET_LOADOUT_ADD/TRIM (launch
 * flags), FLEET_ROLE, FLEET_AGENT_NAME, FLEET_COORDINATOR.
 */
import { join } from 'node:path'

import { allowEntry, repoMcpState } from './loadout-compile.mjs'
import { dropWhy } from './loadout-drops.mjs'

import {
  FLEET_ROOT,
  catalogLines,
  loadoutSig,
  resolveLoadout,
  splitName,
} from './loadout-resolve.mjs'

const csv = (s) =>
  String(s ?? '')
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean)
const quote = (s) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${String(s).replace(/'/g, `'\\''`)}'`)

/** Which harness runs this session, from its own marker variables; `claude` when none says. */
export function harnessOf(env) {
  if (env.FLEET_HARNESS) return env.FLEET_HARNESS
  if (env.CLAUDECODE) return 'claude'
  if (env.CODEX_THREAD_ID || env.CODEX_SANDBOX || env.CODEX_SANDBOX_NETWORK_DISABLED) return 'codex'
  return 'claude'
}

/** How a layer came to choose the loadout, in words. */
export function chosenText(by, { role, files = {} } = {}) {
  const forRole = role ? ` for role ${role}` : ''
  switch (by) {
    case 'session':
      return 'named at launch (`loadout exec <name>`, a coordinator start or `herdr-wt --loadout`)'
    case 'tree':
      return `this tree's ${files.tree ?? '.fleet/loadout.json'}`
    case 'repo':
      return `the repo config${forRole} (${files.repo ?? 'fleet.config.json'})`
    case 'user':
      return `your user config${forRole} (${files.user ?? '~/.config/fleet/config.json'})`
    case 'base':
      return role ? `the plugin's base roles${forRole}` : 'the default: no layer names one'
    case 'repo roles':
    case 'user roles':
    case 'base roles':
      return `named at launch as the role ${role ?? ''}, resolved through the ${by.split(' ')[0]} layer's roles`.replace('role  ', 'role ')
    default:
      return by
        ? `${by} (recorded by the launcher)`
        : 'not recorded (a launcher older than `loadout now`)'
  }
}

/**
 * The command that starts a fresh session on `name`. Through the `claude()` launcher that is the short form,
 * `claude -l <name>` (#396), the one way agents tell the person; add `-c` to keep the conversation. The long
 * `loadout exec` form is for a worker (it names its coordinator), another harness, or `launcher: false` (none set up).
 */
export function startCommand(
  name,
  {
    role,
    coordinator,
    harness = 'claude',
    bin = join(FLEET_ROOT, 'bin', 'loadout'),
    launcher = true,
  } = {},
) {
  if (launcher && harness === 'claude' && !coordinator) return `claude -l ${quote(name)}`
  const parts = [bin, 'exec', name]
  if (role) parts.push('--role', role)
  if (coordinator) parts.push('--coordinator', coordinator)
  parts.push('--', harness)
  return parts.map(quote).join(' ')
}

/**
 * The `now` view as lines.
 * @param {object} loaded from loadLayers
 * @param {{ env: object, show: (r: object) => string, harness?: string, bin?: string, mcpJson?: object|null }} opts
 * @returns {{ lines: string[], launched: boolean, changed: boolean, folderDiffers: boolean, errors: string[] }}
 */
export function nowLines(loaded, { env, show, harness = harnessOf(env), bin, mcpJson = null } = {}) {
  const lines = []
  const launchedName = env.FLEET_LOADOUT || null
  const role = env.FLEET_ROLE || null
  const flags = { add: csv(env.FLEET_LOADOUT_ADD), trim: csv(env.FLEET_LOADOUT_TRIM) }
  const folder = resolveLoadout(loaded, { role })
  const out = { lines, launched: !!launchedName, changed: false, folderDiffers: false, errors: [] }

  if (!launchedName) {
    lines.push(
      'loadout: none: this session was not started through the launcher, so it runs everything installed and switched on (no loadout applied).',
      'role: none · agent name: none · coordinator: none · add-ons: none',
      `fix: run /fleet:loadout setup once (adds the claude() launcher to your shell rc), then start a new session; or start one now with: ${startCommand(folder.name, { role, harness, bin, launcher: false })}`,
      `this folder would pick: ${folder.name} (${chosenText(folder.chosenBy, { role, files: loaded.files })})`,
    )
    lines.push(...body(show(folder)))
    out.errors.push(...folder.errors)
    stackLines(loaded, folder, { role, harness, bin, lines })
    lines.push(UNCHECKED)
    return out
  }

  const now = resolveLoadout(loaded, {
    loadout: launchedName,
    role,
    add: flags.add,
    trim: flags.trim,
  })
  const { addons } = splitName(launchedName)
  lines.push(
    `loadout: ${launchedName} (started through the launcher; how chosen: ${chosenText(env.FLEET_LOADOUT_BY, { role, files: loaded.files })})`,
  )
  lines.push(
    [
      `role: ${role ?? 'none'}`,
      `agent name: ${env.FLEET_AGENT_NAME || 'none'}`,
      `coordinator: ${env.FLEET_COORDINATOR || 'none'}`,
      `add-ons: ${addons.join(', ') || 'none'}`,
      `launch flags: ${[...flags.add.map((f) => `--add ${f}`), ...flags.trim.map((f) => `--trim ${f}`)].join(' ') || 'none'}`,
    ].join(' · '),
  )
  lines.push(...body(show(now)))
  lines.push(...repoMcpLines(now, mcpJson, env))
  out.errors.push(...now.errors)

  // An edit since launch: the same name resolves to something else today (the lines above show today's version).
  const sig = env.FLEET_LOADOUT_SIG
  if (!sig)
    lines.push(
      'changed since launch: unknown (the launcher that started this session recorded no fingerprint; start a fresh session to get one)',
    )
  else if (!now.errors.length && sig !== loadoutSig(now)) {
    out.changed = true
    lines.push(
      `changed since launch: ${launchedName} resolves differently today than when this session started (a config edit since); the lines above are today's, this session still runs the old one. Start fresh to get it: ${startCommand(launchedName, { role, coordinator: env.FLEET_COORDINATOR, harness, bin })}`,
    )
  }
  // The folder now picks another loadout (a `use` or `roles` edit since launch, or a different name given at launch).
  // `loadout add <layer>` restarts on the folder's pick plus the add-on: that is no config change.
  const launchedParts = String(launchedName).split('+')
  const folderParts = String(folder.name).split('+')
  const addedOnly = folder.name !== launchedName && folderParts.every((p) => launchedParts.includes(p))
  if (!folder.errors.length && addedOnly)
    lines.push(`this folder picks ${folder.name}; this session added ${launchedParts.filter((p) => !folderParts.includes(p)).join('+')} (loadout add)`)
  else if (!folder.errors.length && folder.name !== launchedName) {
    out.folderDiffers = true
    if (env.FLEET_LOADOUT_BY === 'session')
      lines.push(
        `this folder alone would pick ${folder.name} (${chosenText(folder.chosenBy, { role, files: loaded.files })}); this session was named ${launchedName} at launch`,
      )
    else
      lines.push(
        `this folder now picks ${folder.name} (${chosenText(folder.chosenBy, { role, files: loaded.files })}), not ${launchedName}: the config changed since launch. Start fresh on it: ${startCommand(folder.name, { role, coordinator: env.FLEET_COORDINATOR, harness, bin })}`,
      )
  }
  stackLines(loaded, now, { role, coordinator: env.FLEET_COORDINATOR, harness, bin, lines })
  lines.push(UNCHECKED)
  return out
}

/** #394: one line per repo `.mcp.json` server this loadout leaves out, with why and the fix; [] when none. */
export function repoMcpLines(r, mcpJson, env = process.env) {
  if (!mcpJson?.mcpServers) return []
  return repoMcpState(r, mcpJson)
    .map((m) => ({ m, entry: allowEntry(mcpJson.mcpServers[m.name], env) }))
    .filter(({ m, entry }) => !m.on || !entry)
    .map(({ m, entry }) => `repo mcp "${m.name}" (.mcp.json): left out: ${dropWhy(m.name, m, entry)}`)
}

const UNCHECKED =
  'not checked: which tools and MCP servers actually connected in this session; a script cannot see them, and this view lists only what the loadout asks for. Live servers: /mcp (Claude Code or Codex). Do not guess the loadout from the tools you see.'

/** showText without its first line (the name line, which `now` writes itself). */
const body = (text) => text.split('\n').slice(1)

function stackLines(loaded, r, { role, coordinator, harness, bin, lines }) {
  const inUse = new Set(['base', ...r.chain, ...r.addons])
  const others = catalogLines(loaded).filter((l) => !inUse.has(l.split(':')[0]))
  if (!others.length) {
    lines.push('can stack on it: nothing (every loadout here is already in it)')
    return
  }
  lines.push('can stack on it (one line each):', ...others.map((l) => `  +${l}`))
  lines.push(`add one to this session, conversation kept: ${bin ?? join(FLEET_ROOT, 'bin', 'loadout')} add <loadout> (#441)`)
}
