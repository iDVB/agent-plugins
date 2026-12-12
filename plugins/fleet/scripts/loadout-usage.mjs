#!/usr/bin/env node
/**
 * loadout-usage — what this repo's Claude Code sessions actually called, for `/fleet:diet` (#247).
 *
 *   loadout-usage [--days N] [--path P …] [--this-tree] [--top N] [--json]
 *
 * Reads `${CLAUDE_CONFIG_DIR:-~/.claude}/projects/<slug>/*.jsonl` (and each session's `subagents/*.jsonl`) for
 * every worktree of the repo at the current folder (`--this-tree`: only this one; `--path`: those folders), and
 * counts, per name: calls, and the sessions that used it at least once. Kinds: skills (Skill tool), commands
 * (typed `/name`), mcp servers and mcp tools, plugins (from `plugin:skill`, `plugin:agent` and plugin MCP
 * servers), agents (subagent types) and built-in tools. Only entries from the last N days (default 30) count.
 *
 * Names only: nothing from a message, a tool input or a result is printed, except the skill or agent name a
 * call names, and that only when it looks like a name.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

export const KINDS = ['skills', 'commands', 'plugins', 'mcp', 'mcpTools', 'agents', 'tools']
const NAME = /^[A-Za-z0-9][A-Za-z0-9:_.@/-]{0,79}$/
const COMMAND = /<command-name>\/?([A-Za-z0-9][A-Za-z0-9:_.-]{0,79})<\/command-name>/g

/** Claude Code's project folder name for a path: every character other than a letter or digit becomes `-`. */
export const slugOf = (path) => resolve(path).replace(/[^A-Za-z0-9]/g, '-')

export function projectsRoot(env = process.env) {
  return join(env.CLAUDE_CONFIG_DIR || join(env.HOME || homedir(), '.claude'), 'projects')
}

/** Every worktree of the repo at `cwd` (git), else just `cwd`. */
export function repoPaths(cwd = process.cwd(), run = spawnSync) {
  const r = run('git', ['worktree', 'list', '--porcelain'], { cwd, encoding: 'utf8' })
  const paths = r.status === 0 ? [...String(r.stdout).matchAll(/^worktree (.+)$/gm)].map((m) => m[1]) : []
  return paths.length ? paths : [cwd]
}

/** [{ file, session }] for the given paths: main transcripts and their subagents' transcripts. */
export function transcripts(paths, { root = projectsRoot(), since = 0 } = {}) {
  const out = []
  const fresh = (f) => {
    try {
      return statSync(f).mtimeMs >= since
    } catch {
      return false
    }
  }
  for (const p of new Set(paths.map(slugOf))) {
    const dir = join(root, p)
    let entries = []
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const e of entries) {
      if (e.isFile() && e.name.endsWith('.jsonl')) {
        const f = join(dir, e.name)
        if (fresh(f)) out.push({ file: f, session: `${p}/${e.name.slice(0, -6)}` })
      } else if (e.isDirectory()) {
        const sub = join(dir, e.name, 'subagents')
        if (!existsSync(sub)) continue
        for (const s of readdirSync(sub)) if (s.endsWith('.jsonl') && fresh(join(sub, s))) out.push({ file: join(sub, s), session: `${p}/${e.name}` })
      }
    }
  }
  return out
}

/** Split an MCP tool name `mcp__<server>__<tool>`; plugin servers are `plugin_<plugin>_<server>`. */
export function parseMcp(name) {
  const m = /^mcp__(.+?)__(.+)$/.exec(name)
  if (!m) return null
  const plugin = /^plugin_([^_]+)_/.exec(m[1])?.[1] ?? null
  return { server: m[1], tool: m[2], plugin }
}

export function newCounts() {
  return { sessions: new Set(), items: Object.fromEntries(KINDS.map((k) => [k, new Map()])) }
}

function bump(counts, kind, name, session) {
  if (!name || !NAME.test(name)) name = '(unnamed)'
  const m = counts.items[kind]
  const row = m.get(name) ?? { calls: 0, sessions: new Set() }
  row.calls++
  row.sessions.add(session)
  m.set(name, row)
}

const pluginOf = (name) => (typeof name === 'string' && name.includes(':') ? name.split(':')[0] : null)

/** Count one transcript's text into `counts`. Entries older than `since` (ms) are skipped. */
export function countTranscript(text, session, counts, { since = 0 } = {}) {
  let used = false
  for (const line of text.split('\n')) {
    if (!line.startsWith('{')) continue
    const typed = line.includes('<command-name>')
    if (!typed && !line.includes('"tool_use"')) continue
    let e
    try {
      e = JSON.parse(line)
    } catch {
      continue
    }
    const t = Date.parse(e.timestamp ?? '')
    if (since && !(t >= since)) continue
    if (e.type === 'user' && typed) {
      const c = e.message?.content
      const body = typeof c === 'string' ? c : Array.isArray(c) ? c.map((x) => (x?.type === 'text' ? x.text : '')).join('\n') : ''
      for (const m of body.matchAll(COMMAND)) {
        used = true
        bump(counts, 'commands', m[1], session)
        const p = pluginOf(m[1])
        if (p) bump(counts, 'plugins', p, session)
      }
      continue
    }
    if (e.type !== 'assistant' || !Array.isArray(e.message?.content)) continue
    for (const b of e.message.content) {
      if (b?.type !== 'tool_use' || typeof b.name !== 'string') continue
      used = true
      const mcp = parseMcp(b.name)
      if (mcp) {
        bump(counts, 'mcp', mcp.server, session)
        bump(counts, 'mcpTools', b.name, session)
        if (mcp.plugin) bump(counts, 'plugins', mcp.plugin, session)
        continue
      }
      bump(counts, 'tools', b.name, session)
      const named = b.name === 'Skill' ? ['skills', b.input?.skill] : b.name === 'Agent' || b.name === 'Task' ? ['agents', b.input?.subagent_type] : null
      if (named && typeof named[1] === 'string') {
        bump(counts, named[0], named[1], session)
        const p = pluginOf(named[1])
        if (p) bump(counts, 'plugins', p, session)
      }
    }
  }
  if (used || text.includes('"type":"assistant"')) counts.sessions.add(session)
}

/** Scan and count. @returns {{ days, paths, sessions, items: { [kind]: [{ name, calls, sessions }] } }} */
export function usage({ paths, days = 30, env = process.env, now = Date.now() } = {}) {
  const since = now - days * 86400000
  const counts = newCounts()
  for (const { file, session } of transcripts(paths, { root: projectsRoot(env), since })) {
    let text
    try {
      text = readFileSync(file, 'utf8')
    } catch {
      continue
    }
    countTranscript(text, session, counts, { since })
  }
  const items = {}
  for (const k of KINDS)
    items[k] = [...counts.items[k]]
      .map(([name, r]) => ({ name, calls: r.calls, sessions: r.sessions.size }))
      .sort((a, b) => b.sessions - a.sessions || b.calls - a.calls || a.name.localeCompare(b.name))
  return { days, paths: paths.length, sessions: counts.sessions.size, items }
}

export function formatText(u, { top = 15 } = {}) {
  const lines = [`${u.sessions} sessions in ${u.paths} path(s), last ${u.days} days (sessions using it · calls)`]
  for (const k of KINDS) {
    const rows = u.items[k]
    if (!rows.length) continue
    const shown = rows.slice(0, top)
    lines.push(`${k}: ${shown.map((r) => `${r.name} ${r.sessions}·${r.calls}`).join(', ')}${rows.length > top ? `, +${rows.length - top} more` : ''}`)
  }
  return lines.join('\n')
}

export function main(argv, { env = process.env, cwd = process.cwd(), out = (s) => process.stdout.write(`${s}\n`), run } = {}) {
  let days = 30
  let top = 15
  let json = false
  let thisTree = false
  const paths = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const num = () => {
      const n = Number(argv[++i])
      if (!Number.isFinite(n) || n <= 0) throw new Error(`${a} needs a positive number`)
      return n
    }
    if (a === '--days') days = num()
    else if (a === '--top') top = num()
    else if (a === '--json') json = true
    else if (a === '--this-tree') thisTree = true
    else if (a === '--path') paths.push(resolve(cwd, argv[++i] ?? '.'))
    else if (a === '-h' || a === '--help') {
      out('usage: loadout-usage [--days N] [--path P …] [--this-tree] [--top N] [--json]')
      return 0
    } else throw new Error(`unknown argument "${a}"`)
  }
  if (!paths.length) paths.push(...(thisTree ? [cwd] : repoPaths(cwd, run)))
  const u = usage({ paths, days, env })
  out(json ? JSON.stringify(u, null, 2) : formatText(u, { top }))
  return 0
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    process.exitCode = main(process.argv.slice(2))
  } catch (e) {
    process.stderr.write(`loadout-usage: ${e.message}\n`)
    process.exitCode = 2
  }
}
