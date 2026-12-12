#!/usr/bin/env node
/**
 * `/tree sweep` (#143): one table of every git worktree across one or more repos, with a suggestion for each
 * (remove / keep / decide). Read-only: it never removes anything; removal stays `/tree rm`.
 *
 *   tree-sweep.mjs [repo ...] [--base REF] [--fetch] [--no-herdr] [--json]
 *
 * Repos: the paths given, else the current repo plus `sweep.repos` from its `fleet.config.json` (paths relative
 * to the repo root). Any path inside a repo or one of its worktrees resolves to that repo.
 * Columns: tree, branch, dirty files, commits ahead of the base (`origin/main`, else `origin/HEAD`, else `main`),
 * merged into the base (`yes`, `squash` when every commit has a patch-equal twin there, `no`), last commit date,
 * Herdr workspace, agents in the tree with their status, suggestion and why. Without Herdr the Herdr columns are
 * `-`. No network unless `--fetch` (`git fetch origin` per repo first).
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const run = (cmd, args, opts = {}) => {
  const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 20_000, ...opts })
  return r.status === 0 ? r.stdout.trim() : null
}
const git = (cwd, ...args) => run('git', ['-C', cwd, ...args])
const real = (p) => {
  try {
    return realpathSync(p)
  } catch {
    return resolve(p)
  }
}

/** The main checkout of the repo that `path` is in (or one of its worktrees), or null. */
export function repoRoot(path) {
  const common = git(path, 'rev-parse', '--path-format=absolute', '--git-common-dir')
  if (!common) return null
  return basename(common) === '.git' ? real(dirname(common)) : real(common)
}

/** Extra repos from `sweep.repos` in the repo's `fleet.config.json`, resolved against the repo root. */
export function configRepos(root) {
  try {
    const cfg = JSON.parse(readFileSync(resolve(root, 'fleet.config.json'), 'utf8'))
    const list = Array.isArray(cfg?.sweep?.repos) ? cfg.sweep.repos : []
    return list.filter((x) => typeof x === 'string' && x).map((p) => (isAbsolute(p) ? p : resolve(root, p)))
  } catch {
    return []
  }
}

/** `git worktree list --porcelain` → [{ path, head, branch, detached, prunable, bare }]. */
export function parseWorktrees(text) {
  const out = []
  for (const block of (text || '').split(/\n\s*\n/)) {
    const t = { path: null, head: null, branch: null, detached: false, prunable: false, bare: false }
    for (const line of block.split('\n')) {
      const [key, ...rest] = line.split(' ')
      const val = rest.join(' ')
      if (key === 'worktree') t.path = val
      else if (key === 'HEAD') t.head = val
      else if (key === 'branch') t.branch = val.replace(/^refs\/heads\//, '')
      else if (key === 'detached') t.detached = true
      else if (key === 'prunable') t.prunable = true
      else if (key === 'bare') t.bare = true
    }
    if (t.path) out.push(t)
  }
  return out
}

/** First of `--base`, origin/main, origin/HEAD, main that resolves. */
export function baseRef(root, wanted) {
  const tries = wanted ? [wanted] : ['origin/main', 'origin/HEAD', 'main']
  return tries.find((r) => git(root, 'rev-parse', '--verify', '--quiet', `${r}^{commit}`)) ?? null
}

const TEMP = /^(\/private)?\/(tmp|var\/folders)\//

/** Git facts for one worktree. */
export function inspect(t, base, root) {
  const row = {
    tree: t.path,
    main: real(t.path) === root,
    branch: t.branch ?? (t.detached ? '(detached)' : '-'),
    exists: existsSync(t.path),
    temp: TEMP.test(real(t.path)) && !TEMP.test(root),
    prunable: t.prunable,
    dirty: null,
    ahead: null,
    merged: null,
    last: null,
  }
  if (!row.exists || t.bare) return row
  const status = git(t.path, 'status', '--porcelain')
  row.dirty = status === null ? null : status.split('\n').filter(Boolean).length
  row.last = git(t.path, 'log', '-1', '--format=%cs')
  if (base && t.head) {
    const ahead = git(root, 'rev-list', '--count', `${base}..${t.head}`)
    row.ahead = ahead === null ? null : Number(ahead)
    if (row.ahead === 0) row.merged = 'yes'
    else if (row.ahead > 200) row.merged = 'no' // too far ahead to be a squash; skip the slow cherry
    else if (row.ahead > 0) {
      const cherry = git(root, 'cherry', base, t.head)
      const lines = (cherry || '').split('\n').filter(Boolean)
      row.merged = lines.length && lines.every((l) => l.startsWith('-')) ? 'squash' : 'no'
    }
  }
  return row
}

/** Herdr view: { workspaces: Map(path → workspace id), agents: [{ name, status, cwd }] }, or null without Herdr. */
export function herdrView(roots) {
  const agentsOut = run('herdr', ['agent', 'list'], { timeout: 5_000 })
  if (agentsOut === null) return null
  const workspaces = new Map()
  for (const root of roots) {
    try {
      const wl = JSON.parse(run('herdr', ['worktree', 'list', '--cwd', root], { timeout: 5_000 }) || '{}')
      for (const w of wl.result?.worktrees ?? []) if (w.open_workspace_id) workspaces.set(real(w.path), w.open_workspace_id)
    } catch {}
  }
  let agents = []
  try {
    agents = (JSON.parse(agentsOut).result?.agents ?? []).map((a) => ({
      name: a.name || a.agent || 'agent',
      status: a.agent_status || 'unknown',
      cwd: a.foreground_cwd || a.cwd || '',
    }))
  } catch {}
  return { workspaces, agents }
}

/** Each agent goes to the deepest tree its cwd is in. */
export function attachHerdr(rows, herdr) {
  for (const r of rows) {
    r.workspace = herdr ? (herdr.workspaces.get(real(r.tree)) ?? null) : undefined
    r.agents = herdr ? [] : undefined
  }
  if (!herdr) return rows
  const trees = rows.map((r) => ({ r, p: real(r.tree) })).sort((a, b) => b.p.length - a.p.length)
  for (const a of herdr.agents) {
    const cwd = real(a.cwd)
    const hit = trees.find(({ p }) => cwd === p || cwd.startsWith(p + '/'))
    if (hit) hit.r.agents.push(a)
  }
  return rows
}

/** remove / keep / decide, with a short reason. */
export function suggest(r) {
  if (r.main) return ['keep', 'main checkout']
  if (!r.exists || r.prunable) return ['remove', 'directory gone: stale entry (git worktree prune)']
  if (r.agents?.some((a) => a.status === 'working')) return ['keep', 'agent working']
  if (r.dirty) return ['decide', `${r.dirty} uncommitted`]
  const merged = r.merged === 'yes' || r.merged === 'squash'
  if (r.temp) return merged ? ['remove', 'in a temp folder: gone on reboot'] : ['decide', 'in a temp folder, not merged']
  if (r.agents?.length) return ['keep', 'agent open']
  if (merged) return r.workspace ? ['decide', 'merged, workspace still open'] : ['remove', r.merged === 'squash' ? 'clean, squash-merged into base' : 'clean, in base']
  if (r.ahead === null) return ['decide', 'no base to compare']
  return ['decide', `${r.ahead} ahead${r.workspace ? ', workspace open' : ', no workspace'}`]
}

export function sweep({ paths, base: wanted, fetch = false, herdr: useHerdr = true, cwd = process.cwd() } = {}) {
  let starts = paths?.length ? paths : [cwd]
  if (!paths?.length) {
    const root = repoRoot(cwd)
    if (root) starts = [root, ...configRepos(root)]
  }
  const repos = []
  const missing = []
  for (const p of starts) {
    const root = existsSync(p) ? repoRoot(p) : null
    if (!root) missing.push(p)
    else if (!repos.includes(root)) repos.push(root)
  }
  const rows = []
  for (const root of repos) {
    if (fetch) git(root, 'fetch', '--quiet', 'origin')
    const base = baseRef(root, wanted)
    for (const t of parseWorktrees(git(root, 'worktree', 'list', '--porcelain'))) {
      rows.push({ repo: basename(root), base, ...inspect(t, base, root) })
    }
  }
  attachHerdr(rows, useHerdr ? herdrView(repos) : null)
  for (const r of rows) [r.suggestion, r.why] = suggest(r)
  return { repos, missing, rows }
}

const dash = (v) => (v === null || v === undefined || v === '' ? '-' : String(v))
const home = process.env.HOME
const short = (p) => (home && p.startsWith(home + '/') ? '~' + p.slice(home.length) : p)

export function table(rows) {
  const head = ['Repo', 'Tree', 'Branch', 'Dirty', 'Ahead', 'Merged', 'Last commit', 'Workspace', 'Agents', 'Suggestion']
  const body = rows.map((r) => [
    r.repo,
    `\`${short(r.tree)}\``,
    r.branch,
    dash(r.dirty),
    dash(r.ahead),
    dash(r.merged),
    dash(r.last),
    r.workspace === undefined ? '-' : (r.workspace ?? 'none'),
    r.agents === undefined ? '-' : r.agents.map((a) => `${a.name} (${a.status})`).join(', ') || 'none',
    `**${r.suggestion}**: ${r.why}`,
  ])
  const line = (cells) => `| ${cells.join(' | ')} |`
  return [line(head), line(head.map(() => '---')), ...body.map(line)].join('\n')
}

function main(argv) {
  const opts = { paths: [], fetch: false, herdr: true, json: false, base: undefined }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--fetch') opts.fetch = true
    else if (a === '--no-herdr') opts.herdr = false
    else if (a === '--json') opts.json = true
    else if (a === '--base') opts.base = argv[++i]
    else if (a === '-h' || a === '--help') {
      console.log('usage: tree-sweep.mjs [repo ...] [--base REF] [--fetch] [--no-herdr] [--json]')
      return 0
    } else opts.paths.push(a)
  }
  const res = sweep(opts)
  if (opts.json) {
    console.log(JSON.stringify(res, null, 2))
    return 0
  }
  if (!res.rows.length) console.log('No worktrees found.')
  else console.log(table(res.rows))
  const bases = [...new Set(res.rows.map((r) => r.base ?? 'none'))]
  console.log(`\nBase: ${bases.join(', ')}. Read-only: remove with /tree rm <name> (or git worktree prune for stale entries).`)
  for (const m of res.missing) console.log(`Not a git repo: ${m}`)
  return 0
}

if (process.argv[1] && real(process.argv[1]) === real(fileURLToPath(import.meta.url))) {
  process.exitCode = main(process.argv.slice(2))
}
