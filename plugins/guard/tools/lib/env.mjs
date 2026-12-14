/**
 * Shared by the guard's command-line tools (`secret`, `secret login`, `agent-gh`, `cred-audit`):
 * who is running (an agent, a human at a terminal, or CI), the repo's settings from `fleet.config.json`,
 * and a readable first line of a CLI's error output.
 *
 * Not a security boundary on its own (an agent controls its own env); the boundary is the credential
 * (a dev-only Doppler service token, a GitHub App token). This only makes the safe path the default and
 * refuses the human-only paths when the caller is visibly an agent or has no terminal.
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

import { findRepoConfig } from '../../secret-guard/lib/config.mjs'

/** Env vars set by coding-agent harnesses in the shells they run. */
export const AGENT_ENV_VARS = [
  'CLAUDECODE',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_SSE_PORT',
  'CODEX_SANDBOX',
  'CODEX_SANDBOX_NETWORK_DISABLED',
  'CODEX_THREAD_ID',
  'CURSOR_AGENT',
  'CURSOR_TRACE_ID',
  'GEMINI_CLI',
  'AIDER_MODEL',
  'OPENCODE',
]

/** @param {NodeJS.ProcessEnv} [env] */
export function agentEnvVar(env = process.env) {
  return AGENT_ENV_VARS.find((name) => env[name] !== undefined && env[name] !== '') ?? null
}

/** A human at an interactive terminal, not inside an agent harness. */
export function isInteractiveHuman(env = process.env) {
  return Boolean(process.stdin.isTTY && process.stdout.isTTY) && agentEnvVar(env) === null
}

/**
 * GitHub Actions, and not an agent harness. `CI=true` alone does not count (anyone can set it), and the
 * agent guard refuses GITHUB_ACTIONS/GITHUB_* assignments on an agent's command line.
 */
export const isCI = (env = process.env) => env.GITHUB_ACTIONS === 'true' && agentEnvVar(env) === null

/** Doppler configs that never reach a local agent shell: prod (`prd`, `prd_*`, `prod`, `production`) and `dev-platform`. */
const BUILTIN_FORBIDDEN = String.raw`(?:prd|prod|production)(?:_[\w-]*)?|dev[_-]platform(?:_[\w-]*)?`
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** The forbidden-config test, plus any names the repo adds in `doppler.forbiddenConfigs`. */
export function forbiddenConfig(settings = repoSettings()) {
  const extra = strings(settings?.doppler?.forbiddenConfigs).map(escapeRe)
  return new RegExp(`^(?:${[BUILTIN_FORBIDDEN, ...extra].join('|')})$`, 'i')
}
export const LOCAL_FORBIDDEN_CONFIG = new RegExp(`^(?:${BUILTIN_FORBIDDEN})$`, 'i')

const strings = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x) : [])

/** The repo's fleet.config.json (at or above `start`), parsed, with its path; `{}` when absent or unreadable. */
export function repoSettings(start = process.env.CLAUDE_PROJECT_DIR || process.cwd()) {
  const file = findRepoConfig(start)
  if (!file) return {}
  try {
    const value = JSON.parse(readFileSync(file, 'utf8'))
    return value && typeof value === 'object' && !Array.isArray(value) ? Object.defineProperty(value, '$file', { value: file }) : {}
  } catch {
    return {}
  }
}

/** The repo root of a settings object (the folder holding fleet.config.json), or null. */
export const settingsRoot = (settings) => (settings?.$file ? dirname(settings.$file) : null)

/**
 * The repo's Doppler settings (`doppler` in fleet.config.json), with defaults:
 *   project    the default project for `secret` (unset: the folder's own Doppler setup decides)
 *   devConfig  the config agents use in that project (default `dev`)
 *   workplace  the Doppler workplace `secret login` expects (id, slug or name)
 *   projects   per-service project/config pairs, for a repo with one Doppler project per service and no
 *              repo-wide dev config: `["api/dev", { "project": "web", "config": "dev_local", "path": "apps/web" }]`.
 *              A bare `"api"` means api/<devConfig>. `path` (relative to the repo root) is the folder whose
 *              Doppler scope gets that pair's read-only token, so plain `doppler run` there reads it; without
 *              one the token sits at a read scope in the checkout's git dir and `secret` passes `--scope`.
 */
export function dopplerSettings(settings = repoSettings()) {
  const d = settings?.doppler ?? {}
  const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null)
  const devConfig = str(d.devConfig) ?? 'dev'
  return {
    project: str(d.project),
    devConfig,
    projects: projectPairs(d.projects, devConfig),
    workplace: str(d.workplace),
    appTokens: d.appTokens && typeof d.appTokens === 'object' ? d.appTokens : null,
    tokenLabel: str(d.tokenLabel) ?? 'local',
  }
}

const SLUG = /^[a-z0-9][\w-]*$/i

/**
 * `doppler.projects` → `[{ project, config, path }]`: entries that are not a slug pair, or whose path leaves the
 * repo, are dropped; duplicates keep the first. Whether a config is allowed is the caller's check.
 */
export function projectPairs(list, devConfig = 'dev') {
  if (!Array.isArray(list)) return []
  const out = new Map()
  for (const entry of list) {
    let project, config, path
    if (typeof entry === 'string') [project, config] = entry.trim().split('/')
    else if (entry && typeof entry === 'object') ({ project, config, path } = entry)
    config = config || devConfig
    if (!SLUG.test(String(project ?? '')) || !SLUG.test(String(config ?? ''))) continue
    const rel = typeof path === 'string' ? path.trim().replace(/^\.\/+|\/+$/g, '') : ''
    if (rel.startsWith('/') || rel.split('/').includes('..')) continue
    const key = `${project}/${config}`
    if (!out.has(key)) out.set(key, { project, config, path: typeof path === 'string' ? rel || '.' : null })
  }
  return [...out.values()]
}

/** `~/x` → absolute. */
export const expandHome = (p, home = homedir()) => (typeof p === 'string' && (p === '~' || p.startsWith('~/')) ? join(home, p.slice(2)) : p)

/**
 * Notices the Doppler CLI prints on stderr before the real error (under a per-folder scope or an env config
 * dir), e.g. "Using DOPPLER_CONFIG_DIR from the environment…". Picking the first line would show only that.
 */
const NOTICE = /^(?:Using DOPPLER_[A-Z_]+ from the environment|Doppler Error:\s*$|Unable to (?:read|load) .*fallback|Warning: .*(?:update|version))/i

/** The first meaningful line of a CLI's stderr (or stdout), skipping Doppler's environment notices. */
export function firstError(text) {
  const lines = String(text ?? '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
  return lines.find((l) => !NOTICE.test(l)) ?? lines[0] ?? ''
}
