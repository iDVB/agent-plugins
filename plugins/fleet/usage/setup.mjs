#!/usr/bin/env node
/**
 * fleet usage setup: find this machine's Claude accounts and wire the usage footer up.
 *
 *   setup.mjs detect [--save] [--json]   read-only: accounts found, the plan, and exactly what apply would write
 *   setup.mjs apply [--yes] [--plan F]   write it (a person runs this: agents can't write settings files)
 *   setup.mjs status                     the footer line, how it was chosen, and every account's line
 *   setup.mjs doctor                     check the installation end to end; exit 1 when something is wrong
 *   setup.mjs remove [--yes] [--purge]   undo apply (restores each status line; --purge also drops accounts.json)
 *   setup.mjs hook                       SessionStart: note this session's config dir, keep the runtime current
 *
 * What apply writes, each existing file backed up as <file>.bak-fleet-<time> first:
 *   ~/.config/fleet/accounts.json     the accounts (config dirs), their labels and the default
 *   ~/.local/share/fleet/usage/       copies of the scripts, two launchers with node's path written in, and
 *                                     manifest.json (what was changed, so remove can put it back)
 *   <config dir>/settings.json        statusLine.command → the collector launcher; the command that was
 *                                     there is kept in the manifest and still run, its output untouched
 *   Herdr's config.toml               one marked line in a multi-line `tab_bar_right`; in any other shape
 *                                     the line is printed to paste instead
 *
 * An account is one config dir with one login. Two logins of one company ("account types") are two
 * accounts that share a `group`. Nothing here knows how accounts are switched, and nothing parses it:
 * the collector records what each session actually ran under.
 *
 * Never read: the login token, the keychain, `.credentials.json`, a settings `env` block. From
 * `.claude.json` only `oauthAccount` (plan type, seat, organisation) and the names of `projects` are used.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

import {
  DEFAULT_FOOTER,
  accountKey,
  accountLine,
  accountView,
  acctFile,
  allAccountsLine,
  configDirOf,
  expandHome,
  findHerdr,
  focusedPane,
  labelFromDir,
  manifestFile,
  normalizeConfig,
  normalizeDir,
  paths,
  readJson,
  resolveAccount,
  seenFile,
  sessionRecords,
  tildify,
  tokensFile,
  writeJson,
  writeText,
} from './lib.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
/** The scripts the status line and Herdr run, copied to the runtime dir. */
export const RUNTIME_SCRIPTS = ['lib.mjs', 'collect.mjs', 'footer.mjs', 'tokens.mjs', 'api.mjs']
export const MARK = '# fleet-usage'
export const REPLACED = '# fleet-usage-replaced: '
const HOUR = 3_600_000
const DAY = 24 * HOUR

// ---------- small helpers ----------

const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`
const tomlString = (s) => `"${String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
const hash8 = (s) => createHash('sha256').update(String(s)).digest('hex').slice(0, 8)

function readText(file) {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return null
  }
}

function realOr(path) {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

function isDir(path) {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

/**
 * Replace a file's content in one step (a reader never sees half a file), keeping its mode. A symlink is
 * followed, never replaced: the file it points at is the one rewritten.
 */
function replaceFile(file, text) {
  const real = realOr(file)
  let mode = 0o600
  try {
    mode = statSync(real).mode & 0o777
  } catch {
    mkdirSync(dirname(real), { recursive: true })
  }
  const tmp = `${real}.tmp-fleet-${process.pid}`
  writeFileSync(tmp, text, { mode })
  renameSync(tmp, real)
}

/** The plugin's version when run from the plugin, null when run from anywhere else. */
export function pluginVersion() {
  const v = readJson(join(HERE, '..', '.claude-plugin', 'plugin.json'))?.version
  return typeof v === 'string' ? v : null
}

/** 1 when a is the newer version, -1 when older, 0 when the same. */
export function compareVersions(a, b) {
  const parts = (v) => String(v ?? '').split('.').map((n) => parseInt(n, 10) || 0)
  const [x, y] = [parts(a), parts(b)]
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0) ? 1 : -1
  }
  return 0
}

function stamp(now) {
  const d = new Date(now)
  const two = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${two(d.getMonth() + 1)}${two(d.getDate())}-${two(d.getHours())}${two(d.getMinutes())}${two(d.getSeconds())}`
}

function ago(ms, now) {
  if (!ms) return 'never'
  const d = now - ms
  if (d < 2 * 60_000) return 'just now'
  if (d < 2 * 3_600_000) return `${Math.round(d / 60_000)} min ago`
  if (d < 2 * DAY) return `${Math.round(d / 3_600_000)} h ago`
  return `${Math.round(d / DAY)} days ago`
}

/** The lines that differ between two texts, with a line of context: enough to show what a write changes. */
export function lineDiff(before, after) {
  const a = (before ?? '').split('\n')
  const b = after.split('\n')
  let head = 0
  while (head < a.length && head < b.length && a[head] === b[head]) head++
  let tail = 0
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++
  const out = []
  if (head > 0) out.push(`  ${a[head - 1]}`)
  for (const line of a.slice(head, a.length - tail)) out.push(`- ${line}`)
  for (const line of b.slice(head, b.length - tail)) out.push(`+ ${line}`)
  if (tail > 0 && a[a.length - tail] !== '') out.push(`  ${a[a.length - tail]}`)
  return out.join('\n')
}

// ---------- where things are ----------

export function herdrConfigFile(env = process.env) {
  const p = paths(env)
  return env.HERDR_CONFIG_PATH || join(env.XDG_CONFIG_HOME || join(p.home, '.config'), 'herdr', 'config.toml')
}

/** Settings an organisation can pin on a machine; a `statusLine` there overrides the account's own. */
export function managedSettingsFile(env = process.env) {
  if (env.FLEET_MANAGED_SETTINGS) return env.FLEET_MANAGED_SETTINGS
  return process.platform === 'darwin' ? '/Library/Application Support/ClaudeCode/managed-settings.json' : '/etc/claude-code/managed-settings.json'
}

export const planFile = (state) => join(state, 'setup-plan.json')

/** The settings file an account really uses (two accounts may share one through a symlink). */
const settingsOf = (configDir) => realOr(join(configDir, 'settings.json'))

/** What each status line is set to: under the home dir it is spelled with $HOME, so settings stay portable. */
export function statusLineCommand(p) {
  const file = join(p.runtime, 'statusline.sh')
  const rel = file.startsWith(p.home + '/') ? file.slice(p.home.length + 1) : null
  return rel && /^[A-Za-z0-9._/-]+$/.test(rel) ? `/bin/sh "$HOME/${rel}"` : `/bin/sh ${shq(file)}`
}

/** True for a status line that already runs a collector launcher, wherever that one is installed. */
const isCollector = (statusLine) => statusLine?.type === 'command' && typeof statusLine.command === 'string' && /fleet\/usage\/statusline\.sh\b/.test(statusLine.command)

/** What Herdr runs. Absolute: the Herdr server's environment is minimal. */
export const footerCommand = (p) => `/bin/sh ${shq(join(p.runtime, 'footer.sh'))}`

// ---------- detect ----------

const TYPES = { claude_max: 'max', claude_pro: 'pro', claude_free: 'free', claude_team: 'team', claude_enterprise: 'enterprise' }
const PERSONAL = new Set(['max', 'pro', 'free'])

/** What `.claude.json` says about the login behind a config dir. Only these fields are ever read. */
export function loginOf(configDir, home) {
  const files = [join(configDir, '.claude.json')]
  if (configDir === normalizeDir(join(home, '.claude'), home)) files.push(join(home, '.claude.json'))
  for (const file of files) {
    const json = readJson(file)
    if (!json) continue
    const o = json.oauthAccount && typeof json.oauthAccount === 'object' ? json.oauthAccount : null
    const str = (v) => (typeof v === 'string' && v ? v : undefined)
    const email = str(o?.emailAddress)
    const rawType = str(o?.organizationType)
    return {
      signedIn: Boolean(o),
      type: rawType ? (TYPES[rawType] ?? rawType.replace(/^claude_/, '')) : undefined,
      seat: str(o?.seatTier),
      orgName: str(o?.organizationName),
      domain: email?.includes('@') ? email.split('@').pop().toLowerCase() : undefined,
      org: str(o?.organizationUuid) ? hash8(o.organizationUuid) : undefined,
      folders: json.projects && typeof json.projects === 'object' ? Object.keys(json.projects) : [],
    }
  }
  return { signedIn: false, folders: [] }
}

function looksLikeConfigDir(dir) {
  return ['settings.json', 'projects', '.claude.json'].some((name) => existsSync(join(dir, name)))
}

/** Every Claude config dir this machine shows a sign of. */
export function findConfigDirs(env, p, existing) {
  const dirs = new Set()
  const add = (dir) => {
    if (typeof dir !== 'string' || !dir) return
    const norm = normalizeDir(dir, p.home)
    if (isDir(norm)) dirs.add(norm)
  }
  add(join(p.home, '.claude'))
  try {
    for (const name of readdirSync(p.home)) {
      if (/^\.claude[-_.].+/.test(name) && isDir(join(p.home, name)) && looksLikeConfigDir(join(p.home, name))) add(join(p.home, name))
    }
  } catch {
    // unreadable home: the other sources still count
  }
  add(env.CLAUDE_CONFIG_DIR)
  for (const a of existing?.accounts ?? []) add(a.configDir)
  for (const rec of sessionRecords(p.state)) add(rec.configDir)
  try {
    for (const name of readdirSync(join(p.state, 'seen'))) add(readJson(join(p.state, 'seen', name))?.configDir)
  } catch {
    // the hook has not run yet
  }
  return [...dirs].sort()
}

function unique(base, taken) {
  let name = base
  for (let n = 2; taken.has(name); n++) name = `${base}${base.match(/\d$/) ? '-' : ''}${n}`
  taken.add(name)
  return name
}

/** `work-ent` → `WE`. */
const initials = (id) => id.split(/[^A-Za-z0-9]+/).filter(Boolean).map((part) => part[0].toUpperCase()).join('').slice(0, 3) || 'A'

function lastUsed(configDir) {
  let newest = 0
  try {
    const projects = join(configDir, 'projects')
    for (const name of readdirSync(projects)) {
      try {
        newest = Math.max(newest, statSync(join(projects, name)).mtimeMs)
      } catch {
        // deleted meanwhile
      }
    }
  } catch {
    // never used
  }
  return newest
}

function readStatusLine(file) {
  const raw = readText(file)
  if (raw === null) return { exists: false, statusLine: null }
  try {
    const json = JSON.parse(raw)
    return { exists: true, statusLine: json && typeof json === 'object' && json.statusLine !== undefined ? json.statusLine : null }
  } catch {
    return { exists: true, statusLine: null, broken: true }
  }
}

/**
 * Look, write nothing. Returns what was found and the plan apply would follow. Ids, labels and groups of
 * accounts already in accounts.json are kept; new config dirs get suggestions.
 */
export function detect({ env = process.env, now = Date.now() } = {}) {
  const p = paths(env)
  const rawExisting = readJson(p.config)
  const existing = rawExisting ? normalizeConfig(rawExisting, p.home) : null
  const manifest = readJson(manifestFile(p.runtime))
  const command = statusLineCommand(p)
  const ids = new Set()
  const labels = new Set()

  const found = findConfigDirs(env, p, existing).map((configDir) => {
    const key = accountKey(configDir, p.home)
    const settings = settingsOf(configDir)
    const { exists, statusLine, broken } = readStatusLine(settings)
    return {
      configDir,
      key,
      login: loginOf(configDir, p.home),
      lastUsed: lastUsed(configDir),
      settings,
      settingsExists: exists,
      settingsBroken: Boolean(broken),
      statusLine,
      ours: statusLine?.type === 'command' && statusLine.command === command,
      known: existing?.accounts.find((a) => a.key === key) ?? null,
    }
  })

  // accounts the person already named keep their names
  for (const f of found) {
    if (f.known) {
      ids.add(f.known.id)
      labels.add(f.known.label)
    }
  }
  // company logins that belong together: one settings file, or one email domain
  const groupOf = new Map()
  const company = found.filter((f) => f.login.type && !PERSONAL.has(f.login.type))
  for (const f of company) {
    const mates = company.filter((g) => g !== f && (g.settings === f.settings || (f.login.domain && g.login.domain === f.login.domain)))
    if (mates.length) groupOf.set(f.key, f.login.domain ? f.login.domain.split('.')[0] : labelFromDir([f, ...mates].map((g) => g.configDir).sort()[0]))
  }

  const defaultDir = normalizeDir(join(p.home, '.claude'), p.home)
  const accounts = found.map((f) => {
    let { id, label, group } = f.known ?? {}
    if (!f.known) {
      const personal = !f.login.type || PERSONAL.has(f.login.type)
      id = unique(f.configDir === defaultDir ? (personal ? 'personal' : 'main') : labelFromDir(f.configDir), ids)
      label = unique(initials(id), labels)
      group = groupOf.get(f.key)
    }
    return {
      id,
      label,
      configDir: f.configDir,
      key: f.key,
      group,
      type: f.login.type,
      org: f.login.org,
      found: f,
      sharesSettingsWith: found.filter((g) => g !== f && g.settings === f.settings).map((g) => g.key),
    }
  })

  const herdrFile = herdrConfigFile(env)
  const herdrText = readText(herdrFile)
  const fallback = existing?.configured && accounts.find((a) => a.id === existing.default) ? existing.default : (accounts.find((a) => a.configDir === defaultDir) ?? accounts[0])?.id
  return {
    paths: p,
    now,
    accounts,
    default: fallback ?? null,
    existing,
    manifest,
    command,
    node: process.execPath,
    herdr: { bin: findHerdr(env, manifest), file: herdrFile, text: herdrText, ...tabBarInfo(herdrText ?? '') },
    plan: {
      version: 1,
      accounts: accounts.map((a) => ({ id: a.id, label: a.label, configDir: tildify(a.configDir, p.home), group: a.group, type: a.type, org: a.org })),
      default: fallback ?? null,
      rules: existing?.rules ?? [],
      footer: existing?.configured ? existing.footer : { ...DEFAULT_FOOTER },
      herdr: { replace: manifest?.herdrConfig?.replace ?? null, intervalSeconds: 15 },
    },
  }
}

// ---------- settings.json: wrap and unwrap the status line ----------

function indentOf(raw) {
  return raw?.match(/^([ \t]+)\S/m)?.[1] ?? '  '
}

function once(haystack, needle) {
  const at = haystack.indexOf(needle)
  return at !== -1 && haystack.indexOf(needle, at + needle.length) === -1
}

/**
 * Point a settings file's status line at `command`. `raw` is the file's text, or null when there is no
 * file. The rest of the file is left as it is: when the old command appears exactly once it is swapped in
 * place, and only otherwise is the file written out again from its parsed form.
 * @returns {{ text: string, original: object | null, changed: boolean }} `original`: the statusLine before
 */
export function wrapSettings(raw, command) {
  const json = raw === null ? {} : JSON.parse(raw)
  if (!json || typeof json !== 'object' || Array.isArray(json)) throw new Error('settings.json is not an object')
  const original = json.statusLine ?? null
  if (original?.type === 'command' && original.command === command) return { text: raw, original, changed: false }
  if (original && typeof original === 'object' && original.type === 'command' && typeof original.command === 'string') {
    const old = JSON.stringify(original.command)
    if (once(raw, old)) return { text: raw.replace(old, () => JSON.stringify(command)), original, changed: true }
  }
  const keep = original && typeof original === 'object' && !Array.isArray(original) ? original : {}
  json.statusLine = { ...keep, type: 'command', command }
  return { text: JSON.stringify(json, null, indentOf(raw)) + '\n', original, changed: true }
}

/**
 * Put a status line back. Only when it is still ours: a status line somebody changed since is left alone.
 * @returns {{ text: string | null, changed: boolean }} `text` null: delete the file (apply had created it)
 */
export function unwrapSettings(raw, command, original, created = false) {
  let json
  try {
    json = JSON.parse(raw)
  } catch {
    return { text: raw, changed: false }
  }
  if (json?.statusLine?.type !== 'command' || json.statusLine.command !== command) return { text: raw, changed: false }
  if (original && typeof original === 'object' && original.type === 'command' && typeof original.command === 'string') {
    const ours = JSON.stringify(command)
    const same = JSON.stringify({ ...json.statusLine, command: original.command }) === JSON.stringify({ ...original })
    if (same && once(raw, ours)) return { text: raw.replace(ours, () => JSON.stringify(original.command)), changed: true }
  }
  if (original === null || original === undefined) delete json.statusLine
  else json.statusLine = original
  if (created && Object.keys(json).length === 0) return { text: null, changed: true }
  return { text: JSON.stringify(json, null, indentOf(raw)) + '\n', changed: true }
}

// ---------- Herdr config.toml: one marked line, no TOML parser ----------

/** Split a TOML line into code and its trailing comment (a `#` inside a string is not a comment). */
function splitComment(line) {
  let quote = null
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (quote === '"' && ch === '\\') i++
    else if (quote && ch === quote) quote = null
    else if (!quote && (ch === '"' || ch === "'")) quote = ch
    else if (!quote && ch === '#') return [line.slice(0, i), line.slice(i)]
  }
  return [line, '']
}

function tabBarBlock(lines) {
  const start = lines.findIndex((l) => /^\s*tab_bar_right\s*=\s*\[\s*$/.test(splitComment(l)[0]))
  if (start === -1) return { shape: lines.some((l) => /^\s*tab_bar_right\s*=/.test(l)) ? 'other' : 'missing' }
  for (let i = start + 1; i < lines.length; i++) {
    const code = splitComment(lines[i])[0].trim()
    if (code === ']') return { shape: 'multiline', start, end: i }
    // one segment per line, or a comment, or nothing: anything else is a shape we don't edit
    if (code !== '' && !/^\{.*\}\s*,?$/.test(code)) return { shape: 'other' }
  }
  return { shape: 'other' }
}

/** What a config.toml's `tab_bar_right` looks like: its shape, its segments and our line if it is there. */
export function tabBarInfo(text) {
  const lines = text.split('\n')
  const block = tabBarBlock(lines)
  if (block.shape !== 'multiline') return { shape: block.shape, segments: [], marked: null }
  const inside = lines.slice(block.start + 1, block.end)
  return {
    shape: 'multiline',
    segments: inside.map((l) => l.trim()).filter((l) => l.startsWith('{') && !l.endsWith(MARK)),
    marked: inside.find((l) => l.trimEnd().endsWith(MARK))?.trim() ?? null,
  }
}

export function segmentLine(command, intervalSeconds = 15) {
  return `{ type = "command", command = ${tomlString(command)}, interval_seconds = ${intervalSeconds}, timeout_seconds = 5 }, ${MARK}`
}

/**
 * Add our segment to a multi-line `tab_bar_right`, or bring it up to date. `replace`: text that picks out
 * one existing segment (a previous usage segment) to switch off; it is kept as a comment and our line takes
 * its place. `status`: added | updated | unchanged | manual (a shape we don't edit: paste the line by hand).
 */
export function editTabBar(text, { command, intervalSeconds = 15, replace = null }) {
  const line = segmentLine(command, intervalSeconds)
  const lines = text.split('\n')
  const block = tabBarBlock(lines)
  if (block.shape !== 'multiline') return { text, status: 'manual', line, replaced: null }
  const within = (i) => i > block.start && i < block.end
  const indentAt = (i) => lines[i].match(/^\s*/)[0]

  let replaced = null
  if (replace) {
    const hits = lines.map((l, i) => i).filter((i) => within(i) && lines[i].includes(replace) && lines[i].trim().startsWith('{') && !lines[i].trimEnd().endsWith(MARK))
    if (hits.length > 1) throw new Error(`"${replace}" matches ${hits.length} tab_bar_right segments; give text that picks out one`)
    if (hits.length === 1) replaced = hits[0]
    else if (!lines.some((l, i) => within(i) && l.trim().startsWith(REPLACED) && l.includes(replace))) throw new Error(`no tab_bar_right segment contains "${replace}"`)
  }

  const marked = lines.findIndex((l, i) => within(i) && l.trimEnd().endsWith(MARK))
  if (marked !== -1) {
    const next = indentAt(marked) + line
    const same = lines[marked] === next && replaced === null
    lines[marked] = next
    if (replaced !== null) lines[replaced] = indentAt(replaced) + REPLACED + lines[replaced].trim()
    return { text: lines.join('\n'), status: same ? 'unchanged' : 'updated', line, replaced: replaced === null ? null : text.split('\n')[replaced].trim() }
  }
  if (replaced !== null) {
    const original = lines[replaced]
    lines.splice(replaced, 1, indentAt(replaced) + REPLACED + original.trim(), indentAt(replaced) + line)
    return { text: lines.join('\n'), status: 'added', line, replaced: original.trim() }
  }
  // append: the segment before ours needs its comma
  let last = -1
  for (let i = block.end - 1; i > block.start; i--) {
    if (splitComment(lines[i])[0].trim().startsWith('{')) {
      last = i
      break
    }
  }
  let indent = '  '
  if (last !== -1) {
    indent = indentAt(last)
    const [code, comment] = splitComment(lines[last])
    if (!code.trimEnd().endsWith(',')) lines[last] = code.trimEnd() + ',' + (comment ? ' ' + comment : '')
  }
  lines.splice(block.end, 0, indent + line)
  return { text: lines.join('\n'), status: 'added', line, replaced: null }
}

/** Take our line out again and switch a replaced segment back on. */
export function restoreTabBar(text) {
  const out = []
  let changed = false
  for (const line of text.split('\n')) {
    if (line.trimEnd().endsWith(MARK) && line.trim().startsWith('{')) {
      changed = true
      continue
    }
    const at = line.indexOf(REPLACED)
    if (at !== -1 && line.slice(0, at).trim() === '') {
      out.push(line.slice(0, at) + line.slice(at + REPLACED.length))
      changed = true
    } else out.push(line)
  }
  return { text: out.join('\n'), changed }
}

// ---------- runtime ----------

function launcher(p, node, script, what) {
  return `#!/bin/sh
# fleet usage: ${what}. Written by the fleet plugin's usage setup; changes here are overwritten.
export FLEET_ACCOUNTS_FILE=${shq(p.config)} FLEET_USAGE_STATE_DIR=${shq(p.state)} FLEET_USAGE_RUNTIME_DIR=${shq(p.runtime)}
[ -n "\${HOME:-}" ] || export HOME=${shq(p.home)}
node=${shq(node)}
if [ ! -x "$node" ]; then
  # the node pinned at setup is gone (a version manager removed it): take another, the last hit winning,
  # so one on PATH beats the usual places and those beat a version manager's folder
  node=
  for c in "$HOME"/.nvm/versions/node/*/bin/node "$HOME/.volta/bin/node" /usr/bin/node /usr/local/bin/node /opt/homebrew/bin/node "$(command -v node 2>/dev/null)"; do
    if [ -n "$c" ] && [ -x "$c" ]; then node=$c; fi
  done
fi
[ -n "$node" ] || exit 0
exec "$node" ${shq(join(p.runtime, script))} "$@"
`
}

/** Copy the scripts and write the launchers. Returns false when a file could not be written. */
export function installRuntime(p, node, from = HERE) {
  try {
    mkdirSync(p.runtime, { recursive: true, mode: 0o700 })
    for (const name of RUNTIME_SCRIPTS) {
      if (!writeText(join(p.runtime, name), readFileSync(join(from, name), 'utf8'))) return false
    }
    for (const [name, script, what] of [['statusline.sh', 'collect.mjs', 'status line collector'], ['footer.sh', 'footer.mjs', 'Herdr footer segment']]) {
      if (!writeText(join(p.runtime, name), launcher(p, node, script, what))) return false
      chmodSync(join(p.runtime, name), 0o755)
    }
    return true
  } catch {
    return false
  }
}

// ---------- apply ----------

/** Check a plan and turn it into accounts with absolute dirs and keys. Throws with what is wrong. */
export function readPlan(plan, p) {
  if (!plan || typeof plan !== 'object' || !Array.isArray(plan.accounts) || plan.accounts.length === 0) throw new Error('the plan lists no accounts')
  const accounts = []
  for (const a of plan.accounts) {
    if (!a || typeof a.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/.test(a.id)) throw new Error(`account id must be a short plain name, got: ${JSON.stringify(a?.id)}`)
    if (typeof a.label !== 'string' || a.label.length > 12 || /[\n\r]/.test(a.label)) throw new Error(`label of ${a.id} must be a short string`)
    if (typeof a.configDir !== 'string' || !a.configDir) throw new Error(`${a.id} has no configDir`)
    const configDir = normalizeDir(a.configDir, p.home)
    if (!isDir(configDir)) throw new Error(`${a.id}: ${a.configDir} is not a folder`)
    if (!looksLikeConfigDir(configDir)) throw new Error(`${a.id}: ${a.configDir} does not look like a Claude config dir`)
    const key = accountKey(configDir, p.home)
    if (accounts.some((x) => x.id === a.id)) throw new Error(`two accounts are called ${a.id}`)
    if (accounts.some((x) => x.key === key)) throw new Error(`${a.configDir} is listed twice`)
    const str = (v) => (typeof v === 'string' && v ? v : undefined)
    accounts.push({ id: a.id, label: a.label, configDir, key, group: str(a.group), type: str(a.type), org: str(a.org) })
  }
  const fallback = plan.default ?? accounts[0].id
  if (!accounts.some((a) => a.id === fallback)) throw new Error(`default "${fallback}" is not one of the accounts`)
  const show = plan.footer?.show ?? DEFAULT_FOOTER.show
  if (show !== 'focused' && show !== 'all') throw new Error('footer.show must be "focused" or "all"')
  const stale = plan.footer?.staleAfterMinutes ?? DEFAULT_FOOTER.staleAfterMinutes
  if (!Number.isFinite(stale) || stale <= 0) throw new Error('footer.staleAfterMinutes must be a positive number')
  const rules = Array.isArray(plan.rules) ? plan.rules : []
  for (const r of rules) {
    if (!r || typeof r.match !== 'string' || !accounts.some((a) => a.id === r.account)) throw new Error(`bad rule: ${JSON.stringify(r)}`)
  }
  const replace = plan.herdr?.replace ?? null
  if (replace !== null && (typeof replace !== 'string' || !replace.trim())) throw new Error('herdr.replace must be text from the segment to replace, or null')
  const interval = plan.herdr?.intervalSeconds ?? 15
  if (!Number.isInteger(interval) || interval < 5 || interval > 3600) throw new Error('herdr.intervalSeconds must be a whole number from 5 to 3600')
  return { accounts, default: fallback, footer: { show, staleAfterMinutes: stale }, rules: rules.map((r) => ({ match: r.match, account: r.account })), herdr: { replace, intervalSeconds: interval } }
}

/** accounts.json as apply writes it. */
function accountsJson(plan, p) {
  const tidy = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined))
  return (
    JSON.stringify(
      {
        version: 1,
        accounts: plan.accounts.map((a) => tidy({ id: a.id, label: a.label, configDir: tildify(a.configDir, p.home), group: a.group, type: a.type, org: a.org })),
        default: plan.default,
        rules: plan.rules,
        footer: plan.footer,
      },
      null,
      2,
    ) + '\n'
  )
}

/**
 * Everything apply would write, worked out without writing: `{ file, before, after, note }` per file,
 * the manifest, and what could not be planned (`problems`).
 */
export function planChanges(rawPlan, { env = process.env, now = Date.now() } = {}) {
  const p = paths(env)
  const plan = readPlan(rawPlan, p)
  const old = readJson(manifestFile(p.runtime))
  const command = statusLineCommand(p)
  const changes = []
  const problems = []
  const notes = []

  changes.push({ file: p.config, before: readText(p.config), after: accountsJson(plan, p), note: 'accounts, labels, default' })

  const wrapped = {}
  const settings = []
  const byFile = new Map()
  for (const a of plan.accounts) byFile.set(settingsOf(a.configDir), [...(byFile.get(settingsOf(a.configDir)) ?? []), a])
  for (const [file, accounts] of byFile) {
    const raw = readText(file)
    const before = old?.settings?.find((s) => s.file === file)
    let result
    try {
      result = wrapSettings(raw, command)
    } catch (err) {
      problems.push(`${tildify(file, p.home)}: ${err.message}; its status line is left alone`)
      continue
    }
    // already ours (or an earlier install of ours, somewhere else): what it wrapped the first time is still
    // what it wraps. Wrapping a wrapper would run the collector twice.
    const ours = !result.changed || isCollector(result.original)
    const original = ours ? (before?.original ?? null) : result.original
    const created = ours ? Boolean(before?.created) : raw === null
    settings.push({ file, accounts: accounts.map((a) => a.key), original, created })
    for (const a of accounts) wrapped[a.key] = original?.type === 'command' && typeof original.command === 'string' ? original.command : null
    if (result.changed) {
      const kept = wrapped[accounts[0].key] ? 'the command it had is kept and still run' : 'it had none: a one-line default is shown'
      changes.push({ file, before: raw, after: result.text, note: `status line of ${accounts.map((a) => a.id).join(' + ')} → the collector (${kept})` })
    }
  }

  // an account that was set up before and is no longer in the plan gets its own status line back
  for (const was of old?.settings ?? []) {
    if (byFile.has(was.file)) continue
    const raw = readText(was.file)
    if (raw === null) continue
    const { text, changed } = unwrapSettings(raw, old.statusLineCommand ?? command, was.original, was.created)
    if (changed) changes.push({ file: was.file, before: raw, after: text ?? '{}\n', note: 'no longer in the plan: its status line is put back' })
  }

  const herdrFile = herdrConfigFile(env)
  const herdrText = readText(herdrFile)
  let herdrConfig = null
  const footer = footerCommand(p)
  if (herdrText === null) {
    notes.push(`No Herdr config at ${tildify(herdrFile, p.home)}. To show the footer, add to its [ui] section:\n  tab_bar_right = [\n    ${segmentLine(footer, plan.herdr.intervalSeconds)}\n  ]`)
  } else {
    try {
      const edit = editTabBar(herdrText, { command: footer, intervalSeconds: plan.herdr.intervalSeconds, replace: plan.herdr.replace })
      if (edit.status === 'manual') {
        notes.push(`tab_bar_right in ${tildify(herdrFile, p.home)} is not a list with one segment per line, so it is not edited. Add this segment to it by hand:\n  ${edit.line}`)
      } else {
        herdrConfig = { file: herdrFile, line: edit.line, replace: plan.herdr.replace, replaced: edit.replaced ?? old?.herdrConfig?.replaced ?? null }
        if (edit.status !== 'unchanged') changes.push({ file: herdrFile, before: herdrText, after: edit.text, note: edit.replaced ? 'footer segment, in place of the one switched off' : 'footer segment' })
      }
    } catch (err) {
      problems.push(`${tildify(herdrFile, p.home)}: ${err.message}`)
    }
  }

  const node = process.execPath
  const herdr = findHerdr(env, old)
  if (!herdr) notes.push('herdr was not found on this machine: the footer can only show the default account until it is.')
  const manifest = {
    v: 1,
    version: pluginVersion() ?? old?.version ?? '0.0.0',
    installedAt: old?.installedAt ?? new Date(now).toISOString(),
    updatedAt: new Date(now).toISOString(),
    node,
    herdr,
    statusLineCommand: command,
    settings,
    wrapped,
    herdrConfig,
  }
  return { p, plan, changes: changes.filter((c) => c.before !== c.after), manifest, problems, notes, herdr }
}

/** Write what planChanges worked out. Returns the backups made. */
export function applyChanges({ p, changes, manifest, herdr }, { now = Date.now(), reload = true } = {}) {
  const backups = []
  const tag = stamp(now)
  if (!installRuntime(p, manifest.node)) throw new Error(`could not write the runtime to ${p.runtime}`)
  for (const s of manifest.settings) s.backup = null
  for (const change of changes) {
    if (change.before !== null) {
      const backup = `${change.file}.bak-fleet-${tag}`
      copyFileSync(change.file, backup)
      backups.push(backup)
      const entry = manifest.settings.find((s) => s.file === change.file)
      if (entry) entry.backup = backup
      if (manifest.herdrConfig?.file === change.file) manifest.herdrConfig.backup = backup
    }
  }
  // the manifest first: the collector must know what it wraps before a status line points at it
  if (!writeJson(manifestFile(p.runtime), manifest)) throw new Error('could not write the manifest')
  for (const change of changes) replaceFile(change.file, change.after)
  let reloaded = false
  if (reload && herdr && manifest.herdrConfig) {
    try {
      execFileSync(herdr, ['server', 'reload-config'], { stdio: 'ignore', timeout: 5000 })
      reloaded = true
    } catch {
      // Herdr is not running: it reads the config when it starts
    }
  }
  return { backups, reloaded }
}

// ---------- remove ----------

/** Undo apply. Returns lines saying what was done. */
export function remove({ env = process.env, now = Date.now(), purge = false, reload = true } = {}) {
  const p = paths(env)
  const manifest = readJson(manifestFile(p.runtime))
  const done = []
  const tag = stamp(now)
  const command = manifest?.statusLineCommand ?? statusLineCommand(p)
  for (const s of manifest?.settings ?? []) {
    const raw = readText(s.file)
    if (raw === null) continue
    const { text, changed } = unwrapSettings(raw, command, s.original, s.created)
    if (!changed) {
      done.push(`${tildify(s.file, p.home)}: its status line is no longer the collector, left as it is`)
      continue
    }
    copyFileSync(s.file, `${s.file}.bak-fleet-${tag}`)
    if (text === null) rmSync(s.file)
    else replaceFile(s.file, text)
    done.push(`${tildify(s.file, p.home)}: status line ${s.original ? 'restored' : 'removed (there was none before)'}`)
  }
  const herdrFile = manifest?.herdrConfig?.file ?? herdrConfigFile(env)
  const herdrText = readText(herdrFile)
  if (herdrText !== null) {
    const { text, changed } = restoreTabBar(herdrText)
    if (changed) {
      copyFileSync(herdrFile, `${herdrFile}.bak-fleet-${tag}`)
      replaceFile(herdrFile, text)
      done.push(`${tildify(herdrFile, p.home)}: footer segment removed${manifest?.herdrConfig?.replaced ? ', the segment it replaced is back on' : ''}`)
      const herdr = findHerdr(env, manifest)
      if (reload && herdr) {
        try {
          execFileSync(herdr, ['server', 'reload-config'], { stdio: 'ignore', timeout: 5000 })
        } catch {
          // not running
        }
      }
    }
  }
  for (const dir of [p.runtime, p.state]) {
    if (existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true })
      done.push(`${tildify(dir, p.home)}: deleted`)
    }
  }
  if (purge && existsSync(p.config)) {
    rmSync(p.config)
    done.push(`${tildify(p.config, p.home)}: deleted`)
  } else if (existsSync(p.config)) done.push(`${tildify(p.config, p.home)}: kept (--purge deletes it)`)
  return done
}

// ---------- hook ----------

/**
 * SessionStart. Does nothing until the footer is set up. Then: notes which config dir this session runs
 * under, brings the runtime copies up to this plugin's version (never down), and returns lines worth
 * telling the session about, each at most once a day.
 */
export function hook({ env = process.env, now = Date.now() } = {}) {
  const p = paths(env)
  const manifest = readJson(manifestFile(p.runtime))
  if (!manifest) return []
  const configDir = configDirOf(env)
  const key = accountKey(configDir, p.home)
  const file = seenFile(p.state, key)
  const seen = readJson(file) ?? {}
  const nudged = seen.nudged && typeof seen.nudged === 'object' ? seen.nudged : {}
  // `.claude.json` can be large: read it at most once an hour per config dir
  const recent = seen.configDir === configDir && now - (Number(seen.at) || 0) < HOUR && now >= (Number(seen.at) || 0)
  const login = recent ? { signedIn: Boolean(seen.signedIn), org: seen.org ?? undefined } : loginOf(configDir, p.home)

  // keep the runtime current: a newer plugin, a launcher or script that went missing, a node that moved
  const mine = pluginVersion()
  const missing = [...RUNTIME_SCRIPTS, 'statusline.sh', 'footer.sh'].some((name) => !existsSync(join(p.runtime, name)))
  const nodeGone = !existsSync(manifest.node ?? '')
  const newer = mine && compareVersions(mine, manifest.version) > 0
  if (newer || ((missing || nodeGone) && mine && compareVersions(mine, manifest.version) >= 0)) {
    const node = nodeGone ? process.execPath : manifest.node
    if (installRuntime(p, node)) writeJson(manifestFile(p.runtime), { ...manifest, version: mine, node, updatedAt: new Date(now).toISOString() })
  }

  const config = normalizeConfig(readJson(p.config), p.home)
  const account = config.accounts.find((a) => a.key === key)
  const lines = []
  const say = (code, text) => {
    if (now - (Number(nudged[code]) || 0) < DAY) return
    nudged[code] = now
    lines.push(text)
  }
  if (!account) {
    say('unknown', `fleet usage: this session runs under ${tildify(configDir, p.home)}, which is not in the usage footer's accounts. Run /fleet:usage setup to add it.`)
  } else {
    if (account.org && login.org && account.org !== login.org) {
      say('org', `fleet usage: ${account.id} is signed in to a different organisation than when the footer was set up. Its label shows "?" until /fleet:usage setup is run again.`)
    }
    const { statusLine } = readStatusLine(settingsOf(configDir))
    const pinned = Object.hasOwn(readJson(managedSettingsFile(env)) ?? {}, 'statusLine')
    if (!pinned && !(statusLine?.type === 'command' && statusLine.command === manifest.statusLineCommand)) {
      say('unwrapped', `fleet usage: the status line of ${account.id} no longer runs the usage collector, so the footer has no fresh numbers for it. Run /fleet:usage doctor.`)
    }
  }
  if (!recent || lines.length) writeJson(file, { v: 1, configDir, signedIn: login.signedIn, org: login.org ?? null, at: recent ? seen.at : now, nudged })
  return lines
}

// ---------- status and doctor ----------

function footerNow(env) {
  const p = paths(env)
  const config = normalizeConfig(readJson(p.config), p.home)
  const opts = { state: p.state, now: Date.now(), staleMs: config.footer.staleAfterMinutes * 60_000 }
  const herdr = findHerdr(env, readJson(manifestFile(p.runtime)))
  const pane = herdr ? focusedPane(herdr, env) : null
  const { account, via } = resolveAccount({ pane, config, state: p.state, home: p.home })
  return { config, focused: accountLine(account, opts), via: pane ? via : 'default (Herdr did not answer)', account: account.id, all: allAccountsLine(config, opts), opts }
}

export function status({ env = process.env } = {}) {
  const p = paths(env)
  if (!existsSync(manifestFile(p.runtime))) return ['The usage footer is not set up on this machine. Run /fleet:usage setup.']
  const f = footerNow(env)
  const lines = [`footer now:   ${f.focused}    (account ${f.account}, found by: ${f.via})`, `all accounts: ${f.all}`, '']
  const sessions = sessionRecords(p.state)
  for (const a of f.config.accounts) {
    const last = Math.max(0, ...sessions.filter((s) => s.key === a.key).map((s) => Number(s.at) || 0))
    lines.push(`${a.id.padEnd(12)} ${accountLine(a, f.opts).padEnd(28)} last session seen ${ago(last, f.opts.now)}`)
  }
  return lines
}

/** @returns {{ ok: boolean | null, what: string }[]} ok null: worth knowing, not a fault */
export function doctor({ env = process.env, now = Date.now() } = {}) {
  const p = paths(env)
  const out = []
  const check = (ok, what) => out.push({ ok, what })
  const manifest = readJson(manifestFile(p.runtime))
  const rawConfig = readJson(p.config)
  if (!manifest || !rawConfig) {
    check(false, `not set up: ${!rawConfig ? tildify(p.config, p.home) : tildify(manifestFile(p.runtime), p.home)} is missing. Run /fleet:usage setup.`)
    return out
  }
  const config = normalizeConfig(rawConfig, p.home)
  const missing = [...RUNTIME_SCRIPTS, 'statusline.sh', 'footer.sh'].filter((name) => !existsSync(join(p.runtime, name)))
  check(missing.length === 0, missing.length ? `runtime files missing in ${tildify(p.runtime, p.home)}: ${missing.join(', ')}` : `runtime ${manifest.version} in ${tildify(p.runtime, p.home)}`)
  const mine = pluginVersion()
  if (mine && compareVersions(mine, manifest.version) > 0) check(null, `the plugin is ${mine}, the runtime ${manifest.version}: it updates itself at the next session start`)
  check(existsSync(manifest.node ?? ''), existsSync(manifest.node ?? '') ? `node: ${manifest.node}` : `node is gone from ${manifest.node}: the launchers search for another; the next session start pins it again`)

  // the footer as Herdr runs it: no environment at all
  if (!missing.includes('footer.sh')) {
    const started = Date.now()
    const res = spawnSync('/bin/sh', [join(p.runtime, 'footer.sh'), '--why'], { env: {}, encoding: 'utf8', timeout: 5000 })
    const ms = Date.now() - started
    const line = (res.stdout ?? '').trim()
    const fine = res.status === 0 && line !== '' && ms < 3000
    check(fine, `footer with an empty environment: ${line ? `"${line}"` : 'printed nothing'} in ${ms} ms${res.stderr ? ` (${res.stderr.trim()})` : ''}`)
  }

  const herdr = findHerdr(env, manifest)
  check(Boolean(herdr), herdr ? `herdr: ${herdr}` : 'herdr was not found: the footer shows the default account only')
  const herdrFile = manifest.herdrConfig?.file ?? herdrConfigFile(env)
  const info = tabBarInfo(readText(herdrFile) ?? '')
  if (info.marked) check(info.marked === manifest.herdrConfig?.line || null, info.marked === manifest.herdrConfig?.line ? `Herdr tab bar has the footer segment (${tildify(herdrFile, p.home)})` : `the footer segment in ${tildify(herdrFile, p.home)} was edited since setup`)
  else check(false, `${tildify(herdrFile, p.home)} has no footer segment. Add to tab_bar_right:\n      ${segmentLine(footerCommand(p), 15)}`)

  if (herdr && !/\$(account|usage)\b/.test(readText(herdrFile) ?? '')) {
    check(null, `sidebar (optional): every Claude pane also tells Herdr its $account and $usage. To show them on agent rows, add them to a row under [ui.sidebar.agents] in ${tildify(herdrFile, p.home)}, for example:\n      rows = [["state_icon", "workspace", "tab"], ["agent", "$account", "$usage"]]`)
  }

  const managed = readJson(managedSettingsFile(env))
  const locked = Boolean(managed && Object.hasOwn(managed, 'statusLine'))
  if (locked) check(null, `managed settings (${managedSettingsFile(env)}) set the status line for every account: the collector cannot run, so accounts show token counts at most`)

  const sessions = sessionRecords(p.state)
  for (const a of config.accounts) {
    const prefix = `${a.id} (${tildify(a.configDir, p.home)})`
    if (!isDir(a.configDir)) {
      check(false, `${prefix}: the folder is gone`)
      continue
    }
    const login = loginOf(a.configDir, p.home)
    if (!login.signedIn) check(null, `${prefix}: not signed in`)
    if (a.org && login.org && a.org !== login.org) check(false, `${prefix}: signed in to a different organisation than at setup; run /fleet:usage setup again`)
    const { statusLine, broken } = readStatusLine(settingsOf(a.configDir))
    const wrappedNow = statusLine?.type === 'command' && statusLine.command === manifest.statusLineCommand
    if (broken) check(false, `${prefix}: settings.json is not valid JSON`)
    else if (!wrappedNow && !locked) check(false, `${prefix}: its status line does not run the collector; run /fleet:usage setup again`)
    const last = Math.max(0, ...sessions.filter((s) => s.key === a.key).map((s) => Number(s.at) || 0))
    const view = accountView(p.state, a.key, now, config.footer.staleAfterMinutes * 60_000)
    const tokens = readJson(tokensFile(p.state, a.key))
    const has = view.five || view.week ? 'has 5h/weekly numbers' : view.tokens ? 'no 5h/weekly window: token counts' : existsSync(acctFile(p.state, a.key)) ? 'its windows are over; waiting for the next session' : 'no numbers yet'
    const skipped = tokens?.shared && tokens.skipped ? `; ${tokens.skipped} sessions in a projects folder shared with another account are not counted (they predate the collector or belong to the other account)` : ''
    check(last ? true : null, `${prefix}: ${accountLine(a, { state: p.state, now, staleMs: config.footer.staleAfterMinutes * 60_000 })}  (last session seen ${ago(last, now)}; ${has}${skipped})`)
  }
  const listed = new Set(config.accounts.map((a) => a.key))
  for (const dir of findConfigDirs(env, p, config)) {
    if (!listed.has(accountKey(dir, p.home))) check(null, `${tildify(dir, p.home)} looks like a Claude config dir and is not in accounts.json; run /fleet:usage setup to add it`)
  }
  return out
}

// ---------- command line ----------

function table(rows) {
  const widths = rows[0].map((_, col) => Math.max(...rows.map((r) => String(r[col]).length)))
  return rows.map((r) => '  ' + r.map((cell, col) => String(cell).padEnd(widths[col])).join('  ').trimEnd()).join('\n')
}

/** An organisation's name for the report: company logins only (a personal plan's "organisation" is the person). */
function orgLabel(login) {
  if (!login.orgName || !login.type || PERSONAL.has(login.type) || login.orgName.includes('@')) return ''
  return `(${login.orgName})`
}

function describeStatusLine(a, accounts) {
  const f = a.found
  if (f.settingsBroken) return 'settings.json is not valid JSON (left alone)'
  const mates = a.sharesSettingsWith.map((key) => accounts.find((x) => x.key === key)?.id).filter(Boolean)
  const shared = mates.length ? `, settings.json shared with ${mates.join(', ')}` : ''
  if (f.ours) return `the collector already${shared}`
  if (f.statusLine?.type === 'command') return `has a command (kept, still run)${shared}`
  return `none${shared}`
}

/** What was found, named as a plan names it: its ids, labels, groups and default; accounts it leaves out are marked. */
export function withPlan(d, plan) {
  const p = d.paths
  const planned = new Map()
  for (const a of Array.isArray(plan?.accounts) ? plan.accounts : []) {
    if (typeof a?.configDir === 'string' && a.configDir) planned.set(accountKey(normalizeDir(a.configDir, p.home), p.home), a)
  }
  const accounts = d.accounts.map((a) => {
    const mine = planned.get(a.key)
    return mine ? { ...a, id: mine.id, label: mine.label, group: mine.group } : { ...a, id: `(${a.id})`, label: 'left out', group: undefined, leftOut: true }
  })
  return { ...d, accounts, default: plan?.default ?? d.default }
}

/** The detect report: what was found, the plan, and what apply would write. */
export function report(d, changes) {
  const p = d.paths
  const out = []
  const n = d.accounts.length
  out.push(`fleet usage: ${n} Claude account${n === 1 ? '' : 's'} found on this machine`, '')
  out.push(
    table([
      ['id', 'label', 'config dir', 'plan', 'signed in', 'last used', 'status line'],
      ...d.accounts.map((a) => [
        a.id,
        a.label || '(none)',
        tildify(a.configDir, p.home),
        [a.type ?? 'unknown', orgLabel(a.found.login)].join(' ').trim(),
        a.found.login.signedIn ? 'yes' : 'no',
        ago(a.found.lastUsed, d.now),
        describeStatusLine(a, d.accounts),
      ]),
    ]),
  )
  out.push('', `  default: ${d.default}`)
  const groups = new Map()
  for (const a of d.accounts) if (a.group) groups.set(a.group, [...(groups.get(a.group) ?? []), a.id])
  for (const [group, ids] of groups) out.push(`  group ${group}: ${ids.join(', ')} (logins of one organisation)`)
  out.push('', 'Folders each account was used in (a check that the accounts are the ones you think):')
  for (const a of d.accounts) {
    // scratch folders under /tmp are noise, but a home that itself lives under /tmp (CI, tests) keeps its own
    const inHome = (f) => p.home && (f === p.home || f.startsWith(`${p.home}/`))
    const folders = a.found.login.folders.filter((f) => (inHome(f) || !/^\/(private\/)?tmp\//.test(f)) && isDir(f)).map((f) => tildify(f, p.home))
    out.push(`  ${a.id}: ${folders.slice(-4).join(', ') || 'none recorded'}${folders.length > 4 ? ` (+${folders.length - 4} more)` : ''}`)
  }
  out.push('', `Herdr: ${d.herdr.bin ?? 'not found'}; config ${tildify(d.herdr.file, p.home)}${d.herdr.text === null ? ' (missing)' : ''}`)
  if (d.herdr.shape === 'multiline') {
    const commands = d.herdr.segments.filter((s) => /type\s*=\s*"command"/.test(s))
    out.push(`  tab_bar_right has ${d.herdr.segments.length} segment(s)${d.herdr.marked ? ' and the footer segment' : ''}.`)
    if (commands.length && !d.herdr.marked) {
      out.push('  Command segments there now. If one of them is an older usage readout, put a piece of its text in the plan as herdr.replace:')
      for (const c of commands) out.push(`    ${c.length > 150 ? c.slice(0, 147) + '...' : c}`)
    }
  }
  out.push('', `node: ${d.node}`)
  if (changes) {
    out.push('', changes.changes.length ? 'What apply would write (every existing file is backed up first):' : 'Nothing to write: this plan is already applied.')
    for (const c of changes.changes) {
      out.push('', `${tildify(c.file, p.home)}${c.before === null ? ' (new)' : ''}: ${c.note}`)
      out.push(c.before === null && c.file === p.config ? c.after.trimEnd().split('\n').map((l) => `+ ${l}`).join('\n') : lineDiff(c.before, c.after))
    }
    out.push('', `${tildify(p.runtime, p.home)}/: the scripts, two launchers and manifest.json`)
    for (const note of changes.notes) out.push('', note)
    for (const problem of changes.problems) out.push('', `PROBLEM: ${problem}`)
  }
  return out.join('\n')
}

function ask(question) {
  return new Promise((done) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout })
    rl.question(question, (answer) => {
      rl.close()
      done(answer.trim().toLowerCase())
    })
  })
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const [cmd, ...rest] = argv
  const has = (flag) => rest.includes(flag)
  const value = (flag) => (rest.includes(flag) ? rest[rest.indexOf(flag) + 1] : undefined)
  const print = (text) => process.stdout.write(text + '\n')
  const p = paths(env)

  if (cmd === 'hook') {
    if (env.FLEET_LOADOUT_HOOKS != null && !env.FLEET_LOADOUT_HOOKS.split(/[\s,]+/).some((x) => x === 'usage' || x === '*')) return
    try {
      const lines = hook({ env })
      if (lines.length) print(lines.join('\n'))
    } catch {
      // a session start never fails over this
    }
    return 0
  }

  if (cmd === 'detect') {
    const d = detect({ env })
    if (d.accounts.length === 0) {
      print('fleet usage: no Claude config dir found (looked for ~/.claude, ~/.claude-* and CLAUDE_CONFIG_DIR).')
      return 1
    }
    if (has('--json')) {
      print(JSON.stringify(d.plan, null, 2))
      return 0
    }
    // a saved plan is the one being worked on: show what IT would write
    const saved = has('--fresh') ? null : readJson(planFile(p.state))
    let plan = saved ?? d.plan
    let changes
    try {
      changes = planChanges(plan, { env })
    } catch (err) {
      print(`The saved plan (${tildify(planFile(p.state), p.home)}) has a problem: ${err.message}\nShowing a fresh plan instead.\n`)
      plan = d.plan
      changes = planChanges(plan, { env })
    }
    const shown = withPlan(d, plan)
    print(report(shown, changes))
    const left = shown.accounts.filter((a) => a.leftOut)
    if (left.length) print(`\nLeft out of the plan: ${left.map((a) => tildify(a.configDir, p.home)).join(', ')}. To include one, add it to the plan, or start over with detect --fresh --save.`)
    if (has('--save')) {
      writeText(planFile(p.state), JSON.stringify(plan, null, 2) + '\n')
      print(`\nPlan saved to ${tildify(planFile(p.state), p.home)}. Edit ids, labels, default, footer.show or herdr.replace there, then run detect again to see the result.`)
    } else if (saved) print(`\n(Showing the saved plan, ${tildify(planFile(p.state), p.home)}. detect --fresh ignores it.)`)
    return 0
  }

  if (cmd === 'apply') {
    const file = value('--plan') ? expandHome(value('--plan'), p.home) : planFile(p.state)
    const plan = readJson(file) ?? (value('--plan') ? null : detect({ env }).plan)
    if (!plan) {
      print(`fleet usage: no plan at ${file}`)
      return 2
    }
    let changes
    try {
      changes = planChanges(plan, { env })
    } catch (err) {
      print(`fleet usage: the plan has a problem: ${err.message}`)
      return 2
    }
    print(report(withPlan(detect({ env }), plan), changes))
    if (changes.problems.length) {
      print('\nNothing was written. Fix the problem above, then run apply again.')
      return 2
    }
    if (!has('--yes')) {
      if (!process.stdin.isTTY) {
        print('\nNothing was written. Run again with --yes to write it.')
        return 2
      }
      if (!['y', 'yes'].includes(await ask('\nWrite these changes? [y/N] '))) {
        print('Nothing was written.')
        return 2
      }
    }
    const { backups, reloaded } = applyChanges(changes)
    if (!value('--plan')) rmSync(planFile(p.state), { force: true })
    print(`\nDone. ${changes.changes.length} file(s) written, runtime ${changes.manifest.version} installed.`)
    if (backups.length) print(`Backups:\n${backups.map((b) => `  ${tildify(b, p.home)}`).join('\n')}`)
    if (changes.manifest.herdrConfig) print(reloaded ? 'Herdr reloaded its config.' : 'Herdr did not reload (not running?). Run: herdr server reload-config')
    print('Each account shows numbers after its next session renders a status line. Undo with: setup.mjs remove --yes')
    return 0
  }

  if (cmd === 'status') {
    print(status({ env }).join('\n'))
    return 0
  }

  if (cmd === 'doctor') {
    const checks = doctor({ env })
    for (const c of checks) print(`${c.ok === true ? 'ok  ' : c.ok === false ? 'FAIL' : 'note'}  ${c.what}`)
    const failed = checks.filter((c) => c.ok === false).length
    print(failed ? `\n${failed} problem(s).` : '\nAll good.')
    return failed ? 1 : 0
  }

  if (cmd === 'remove') {
    if (!has('--yes')) {
      if (!process.stdin.isTTY) {
        print('fleet usage: remove restores each status line, takes the footer segment out of the Herdr config and deletes the runtime and state. Run again with --yes.')
        return 2
      }
      if (!['y', 'yes'].includes(await ask('Remove the usage footer from this machine? [y/N] '))) return 2
    }
    const done = remove({ env, purge: has('--purge') })
    print(done.length ? done.join('\n') : 'Nothing to remove.')
    return 0
  }

  process.stderr.write('usage: setup.mjs detect [--save] [--json] [--fresh] | apply [--yes] [--plan <file>] | status | doctor | remove [--yes] [--purge] | hook\n')
  return 2
}

/** Started as a script? Real paths, so a symlinked plugins folder still runs main (#382). Inline: the runtime copy stands alone. */
const isMain = () => {
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (isMain()) {
  main().then(
    (code) => {
      process.exitCode = code
    },
    (err) => {
      process.stderr.write(`fleet usage: ${err.message}\n`)
      process.exitCode = process.argv[2] === 'hook' ? 0 : 1
    },
  )
}
