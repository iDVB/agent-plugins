/**
 * Launch notes (#307, #394): what the resolved loadout drops that the repo itself has, one stderr line each, so a
 * first launch in a new repo shows it. Two kinds:
 * - a `.mcp.json` server the compiled `allowedMcpServers` leaves out, however it is approved (the repo's settings,
 *   or per person through `/mcp`): since #394 they are on unless a `never` or a trim names them, or their entry
 *   can't be used (an unset variable), and the line says which;
 * - a repo skill (`.claude/skills/<dir>/SKILL.md`) the compiled `skillOverrides` turns off.
 * Quiet when nothing is dropped. `FLEET_LAUNCH_NOTES=off` hides them. The lines go to the launcher's stderr, never
 * into the session.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { allowEntry } from './loadout-compile.mjs'

const readJson = (f) => {
  try {
    return JSON.parse(readFileSync(f, 'utf8'))
  } catch {
    return null
  }
}

/** The `.mcp.json` server names this repo's own settings switch on. */
export function repoEnabledServers(root, mcpJson) {
  const names = Object.keys(mcpJson?.mcpServers ?? {})
  let all = false
  const on = new Set()
  const off = new Set()
  for (const f of ['settings.json', 'settings.local.json']) {
    const s = readJson(join(root, '.claude', f))
    if (!s || typeof s !== 'object') continue
    if (typeof s.enableAllProjectMcpServers === 'boolean') all = s.enableAllProjectMcpServers
    for (const n of Array.isArray(s.enabledMcpjsonServers) ? s.enabledMcpjsonServers : []) on.add(String(n))
    for (const n of Array.isArray(s.disabledMcpjsonServers) ? s.disabledMcpjsonServers : []) off.add(String(n))
  }
  return names.filter((n) => (all || on.has(n)) && !off.has(n))
}

/** Why a `.mcp.json` server is left out, and the fix. */
export function dropWhy(name, st, entry) {
  if (!entry) return 'its entry has an unset variable or no url/command (set the variable, or give it a default: ${VAR:-value})'
  if (st && !st.on && st.by.startsWith('never')) return `${st.by} lists it (remove it there to keep it)`
  if (st && !st.on) return `${st.by} (drop that trim, or add mcp:${st.catalog ?? name} to keep it)`
  return `no loadout entry carries it (add catalog.mcp.${name} = { "mcpJson": "${name}" } and mcp:${name} to the loadout)`
}

/** The repo's own skills, as [{ dir, names }] (the folder name and a frontmatter `name:` when it differs). */
export function repoSkills(root) {
  const dir = join(root, '.claude', 'skills')
  let list
  try {
    list = readdirSync(dir)
  } catch {
    return []
  }
  const out = []
  for (const d of list.sort()) {
    const file = join(dir, d, 'SKILL.md')
    if (!existsSync(file)) continue
    let fm = null
    try {
      fm = /^---\n[\s\S]*?^name:\s*["']?([^"'\n]+?)["']?\s*$/m.exec(readFileSync(file, 'utf8'))?.[1] ?? null
    } catch {}
    out.push({ dir: d, names: [...new Set([d, fm].filter(Boolean))] })
  }
  return out
}

/**
 * The note lines for one compiled Claude launch.
 * @param {{ root: string|null, loadout: string, settings: object, mcpJson?: object|null, env?: object }} o
 * @returns {string[]}
 */
export function launchDrops({ root, loadout, settings, mcpJson = null, env = process.env, repoMcp = null }) {
  if (!root || !settings || String(env.FLEET_LAUNCH_NOTES ?? '').toLowerCase() === 'off') return []
  const lines = []
  const allow = Array.isArray(settings.allowedMcpServers) ? settings.allowedMcpServers.map((a) => JSON.stringify(a)) : null
  if (allow) {
    const enabled = new Set(repoEnabledServers(root, mcpJson))
    const state = new Map((repoMcp ?? []).map((m) => [m.name, m]))
    for (const n of Object.keys(mcpJson?.mcpServers ?? {})) {
      const e = allowEntry(mcpJson.mcpServers[n], env)
      if (e && allow.includes(JSON.stringify(e))) continue
      lines.push(`loadout ${loadout}: leaves out .mcp.json server "${n}"${enabled.has(n) ? ", which this repo's settings enable" : ''}: ${dropWhy(n, state.get(n), e)}`)
    }
  }
  const overrides = settings.skillOverrides ?? {}
  for (const s of repoSkills(root)) {
    const name = s.names.find((n) => overrides[n] === 'off')
    if (name) lines.push(`loadout ${loadout}: turns off repo skill "${name}" (.claude/skills/${s.dir}) (add it to the loadout to keep it)`)
  }
  if (lines.length) lines[lines.length - 1] += '; FLEET_LAUNCH_NOTES=off hides these lines'
  return lines
}
