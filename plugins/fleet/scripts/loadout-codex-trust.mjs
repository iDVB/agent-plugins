/**
 * Codex hook trust (#270). Codex runs a plugin's hooks only while `[hooks.state."<key>"]` in `$CODEX_HOME/config.toml`
 * trusts them, and a plugin update changes what is trusted: until the person opens Codex and trusts the hooks again,
 * every hook of the updated plugin is skipped, silently, the guard's self-test included.
 *
 * This reproduces Codex 0.177's check, read-only (nothing here writes under `$CODEX_HOME`):
 *   key    `<plugin id>:<hooks file, relative to the plugin root>:<event_snake>:<group>:<handler>`
 *   hash   `trusted_content_hash` is a SHA-256 over the plugin bundle (`codex-plugin-bundle-v1`: every entry's
 *          relative path, kind, size and bytes, depth first in name order, skipping `__pycache__`, `.venv`, `*.pyc`
 *          and `*.egg-info`), so a release that changes any file of the plugin (its hooks file too) stales it.
 * `trusted_hash` also covers Codex's normalised hook declaration, which isn't reproduced here; the bundle hash covers
 * the same file. A state with no `trusted_content_hash` (trusted by an older Codex) is reported as unverified.
 *
 * Checked: the enabled plugins in `config.toml` from the guard's marketplace (else the fleet's) that declare Codex
 * hooks, in their install folder `$CODEX_HOME/plugins/cache/<marketplace>/<name>/<version>`.
 */
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { parseCodexPlugins } from './loadout-codex.mjs'

export const TRUST_FIX = 'open codex once and choose "Trust all and continue"'

const EVENT_KEYS = {
  PreToolUse: 'pre_tool_use',
  PermissionRequest: 'permission_request',
  PostToolUse: 'post_tool_use',
  PreCompact: 'pre_compact',
  PostCompact: 'post_compact',
  PreModelRequest: 'pre_model_request',
  PostModelRequest: 'post_model_request',
  SessionStart: 'session_start',
  SessionEnd: 'session_end',
  UserPromptSubmit: 'user_prompt_submit',
  SubagentStart: 'subagent_start',
  SubagentStop: 'subagent_stop',
  Stop: 'stop',
  Interrupt: 'interrupt',
}

const u64 = (n) => {
  const b = Buffer.alloc(8)
  b.writeBigUInt64LE(BigInt(n))
  return b
}
const skipped = (name) => name === '__pycache__' || name === '.venv' || name.endsWith('.pyc') || name.endsWith('.egg-info')

/** Codex's `plugin_content_hash`: `sha256:<hex>` of the bundle at `root`. Throws on a symlink or other entry type. */
export function pluginContentHash(root) {
  if (!lstatSync(root).isDirectory()) throw new Error(`${root}: plugin root is not a directory`)
  const hash = createHash('sha256')
  hash.update('codex-plugin-bundle-v1')
  const pending = [root]
  while (pending.length) {
    const path = pending.pop()
    const rel = relative(root, path).split(sep).join('/')
    const base = rel.split('/').pop()
    if (rel && skipped(base)) continue
    const name = Buffer.from(rel)
    hash.update(u64(name.length))
    hash.update(name)
    const st = lstatSync(path)
    if (st.isDirectory()) {
      hash.update('directory')
      const entries = readdirSync(path).map((n) => Buffer.from(n))
      entries.sort(Buffer.compare)
      for (let i = entries.length - 1; i >= 0; i--) pending.push(join(path, entries[i].toString()))
    } else if (st.isFile()) {
      hash.update('file')
      hash.update(u64(st.size))
      const bytes = readFileSync(path)
      if (bytes.length !== st.size) throw new Error(`${path}: changed while hashing`)
      hash.update(bytes)
    } else throw new Error(`unsupported plugin entry type: ${path}`)
  }
  return `sha256:${hash.digest('hex')}`
}

/** `[hooks.state."<key>"]` tables of a config.toml → Map key → { trusted_hash?, trusted_content_hash?, enabled? }. */
export function parseHookStates(text) {
  const out = new Map()
  let cur = null
  for (const line of String(text).split('\n')) {
    const h = line.match(/^\s*\[([^\]]+)\]\s*$/)
    if (h) {
      const m = h[1].match(/^hooks\.state\."((?:[^"\\]|\\.)*)"$/)
      cur = m ? {} : null
      if (m) out.set(m[1].replace(/\\(.)/g, '$1'), cur)
      continue
    }
    if (!cur) continue
    const kv = line.match(/^\s*(trusted_hash|trusted_content_hash)\s*=\s*"([^"]*)"\s*$/)
    if (kv) cur[kv[1]] = kv[2]
    const en = line.match(/^\s*enabled\s*=\s*(true|false)\s*$/)
    if (en) cur.enabled = en[1] === 'true'
  }
  return out
}

const versionKey = (v) => v.split(/[.-]/).map((p) => (/^\d+$/.test(p) ? p.padStart(8, '0') : p)).join('.')

/** The install folder of `name@market` (the newest version folder), or null. */
export function pluginRoot(home, id) {
  const [name, market] = id.split('@')
  const dir = join(home, 'plugins', 'cache', market ?? '', name)
  if (!market || !existsSync(dir)) return null
  const versions = readdirSync(dir).filter((v) => lstatSync(join(dir, v)).isDirectory())
  if (!versions.length) return null
  versions.sort((a, b) => (versionKey(a) < versionKey(b) ? -1 : versionKey(a) > versionKey(b) ? 1 : 0))
  return join(dir, versions.at(-1))
}

/** The plugin's Codex hooks file, relative to its root (`hooks/codex.json`), from `plugin.json`, or null. */
export function hooksFileOf(root) {
  for (const f of ['plugin.json', join('.codex-plugin', 'plugin.json')]) {
    let m
    try {
      m = JSON.parse(readFileSync(join(root, f), 'utf8'))
    } catch {
      continue
    }
    const h = m?.extensions?.['com.openai']?.hooks ?? (typeof m?.hooks === 'string' ? m.hooks : null)
    if (typeof h === 'string' && h) return h.replace(/^\.\//, '')
  }
  return null
}

/** The trust keys of one plugin's hooks file. */
export function hookKeys(id, root, file) {
  const doc = JSON.parse(readFileSync(join(root, file), 'utf8'))
  const keys = []
  for (const [event, groups] of Object.entries(doc?.hooks ?? {})) {
    const label = EVENT_KEYS[event]
    if (!label || !Array.isArray(groups)) continue
    groups.forEach((g, gi) => (Array.isArray(g?.hooks) ? g.hooks : []).forEach((_, hi) => keys.push(`${id}:${file}:${label}:${gi}:${hi}`)))
  }
  return keys
}

/**
 * Trust status of the fleet marketplace's Codex hooks.
 * @returns {{ ok: boolean, plugins: Array<{ id, version, status: 'trusted'|'stale'|'unverified'|'error', untrusted: string[], detail?: string }>, lines: string[] }}
 *   `ok` is false when any plugin is stale (some hook untrusted or trusted for other content).
 */
export function codexHookTrust({ home, readFile = (f) => readFileSync(f, 'utf8') } = {}) {
  let config = ''
  try {
    config = readFile(join(home, 'config.toml'))
  } catch {
    return { ok: true, plugins: [], lines: [`codex hooks: no ${join(home, 'config.toml')}; nothing to check`] }
  }
  const enabled = parseCodexPlugins(config).filter((p) => p.enabled && p.id.includes('@'))
  const marketOf = (name) => enabled.find((p) => p.name === name)?.id.split('@')[1]
  const market = marketOf('guard') ?? marketOf('fleet')
  if (!market) return { ok: true, plugins: [], lines: ['codex hooks: neither guard nor fleet is enabled in Codex; nothing to check'] }
  const states = parseHookStates(config)
  const plugins = []
  for (const p of enabled.filter((x) => x.id.endsWith(`@${market}`))) {
    const root = pluginRoot(home, p.id)
    const file = root && hooksFileOf(root)
    if (!file) continue
    const version = root.split(sep).pop()
    try {
      const keys = hookKeys(p.id, root, file)
      const content = pluginContentHash(root)
      const untrusted = []
      let legacy = 0
      for (const k of keys) {
        const st = states.get(k)
        if (st?.enabled === false) continue
        if (!st?.trusted_hash) untrusted.push(k)
        else if (st.trusted_content_hash === undefined) legacy++
        else if (st.trusted_content_hash !== content) untrusted.push(k)
      }
      const status = untrusted.length ? 'stale' : legacy ? 'unverified' : 'trusted'
      plugins.push({ id: p.id, version, status, untrusted })
    } catch (e) {
      plugins.push({ id: p.id, version, status: 'error', untrusted: [], detail: e.message })
    }
  }
  const lines = plugins.map((p) => {
    const head = `codex hooks: ${p.id} ${p.version}`
    if (p.status === 'trusted') return `${head} trusted`
    if (p.status === 'unverified') return `${head} trusted by an older Codex; can't verify (${TRUST_FIX} to re-check)`
    if (p.status === 'error') return `${head} can't check: ${p.detail}`
    return `${head} NOT trusted (${p.untrusted.length} hook${p.untrusted.length === 1 ? '' : 's'}): Codex skips them; ${TRUST_FIX}`
  })
  return { ok: !plugins.some((p) => p.status === 'stale'), plugins, lines }
}
