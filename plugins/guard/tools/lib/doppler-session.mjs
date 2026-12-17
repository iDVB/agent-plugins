/**
 * Doppler credentials the `secret` tools use for writes, without a standing user login on disk:
 *
 *   - write scopes: `secret login` installs one READ/WRITE service token per dev config at a scope inside
 *     this checkout's git dir (`<git dir>/secret-write/<project>/<config>`). Nothing runs from there, so plain
 *     `doppler` in the checkout keeps the folder's read-only token; only `secret set|create|delete` pass
 *     `--scope <write scope>`. The token lives in Doppler's own store (keyring / CLI config), never a repo file.
 *   - read scopes (`<git dir>/secret-read/<project>/<config>`): a READ-ONLY token per service config in a repo
 *     with a Doppler project per service (`doppler.projects`); `secret` passes `--scope` for that project/config.
 *   - a temporary user login (`tempLogin`): for prod configs and new projects. Private DOPPLER_CONFIG_DIR in a
 *     temp folder, `--no-copy` so the auth code never reaches the clipboard, the person approves it in the
 *     browser, revoked and deleted on exit, error, Ctrl-C, SIGHUP, SIGTERM. Nothing persists.
 *
 * Prints identities and names only, never a token.
 */
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { firstError } from './env.mjs'

/** This checkout's git dir (per worktree), absolute; null outside a repo. */
export function gitDir(cwd = process.cwd()) {
  const r = spawnSync('git', ['rev-parse', '--absolute-git-dir'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
  return r.status === 0 ? r.stdout.trim() : null
}

const SLUG = /^[a-z0-9][\w-]*$/i

/** The scope that holds the read/write token for project/config in this checkout, or null. */
export function writeScope(project, config, dir = gitDir()) {
  if (!dir || !SLUG.test(String(project ?? '')) || !SLUG.test(String(config ?? ''))) return null
  return join(dir, 'secret-write', project, config)
}

/**
 * The scope that holds the READ-ONLY token for a per-service project/config (fleet.config.json `doppler.projects`
 * without a `path`, or a deploy-spec source in a repo with no repo-wide dev config), or null.
 */
export function readScope(project, config, dir = gitDir()) {
  if (!dir || !SLUG.test(String(project ?? '')) || !SLUG.test(String(config ?? ''))) return null
  return join(dir, 'secret-read', project, config)
}

/** Every scope that holds a token of its own (not inherited), from the CLI config in memory; never a token. */
export function scopesWithTokens(env = process.env) {
  const r = spawnSync('doppler', ['configure', '--all', '--json'], { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'ignore'] })
  if (r.status !== 0) return new Set()
  try {
    return new Set(Object.entries(JSON.parse(r.stdout) ?? {}).filter(([, v]) => v?.token).map(([k]) => k))
  } catch {
    return new Set()
  }
}

/** Make the scope folder (Doppler resolves scopes by path). */
export const ensureScopeDir = (scope) => mkdirSync(scope, { recursive: true })

/**
 * Does a token exist for exactly this scope (not inherited from a parent folder)? Reads the CLI config in
 * memory only; the token itself is never returned.
 */
export function tokenScopedExactlyTo(dir, env = process.env) {
  const r = spawnSync('doppler', ['configure', '--all', '--json'], { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'ignore'] })
  if (r.status !== 0) return false
  try {
    return Boolean(JSON.parse(r.stdout)?.[dir]?.token)
  } catch {
    return false
  }
}

/** @param {{ slug?: string, name?: string, id?: string } | undefined} wp @param {string} expected */
export const sameWorkplace = (wp, expected) => Boolean(wp) && [wp.slug, wp.name, wp.id].some((v) => v && String(v).toLowerCase() === expected.toLowerCase())

/** `doppler me` for a scope: type, name, workplace. Null when it fails. */
export function me(scope, env = process.env) {
  const r = spawnSync('doppler', ['me', '--json', '--scope', scope], { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'] })
  if (r.status !== 0) return null
  try {
    const j = JSON.parse(r.stdout)
    return { type: String(j.type ?? ''), name: j.name ?? '', workplace: { slug: j.workplace?.slug, name: j.workplace?.name, id: j.workplace?.id } }
  } catch {
    return null
  }
}

/**
 * Values that are a Doppler credential or a `doppler login` auth code, not the secret someone meant to copy.
 * `doppler login` used to put its auth code on the clipboard; a flow that logged in and then read the clipboard
 * stored the code instead of the secret. Returns why, or null.
 *   user:  a CLI / personal token (dp.ct. / dp.pt.): never stored, whatever the flag.
 *   token: another Doppler token (dp.st. service, dp.sa. service account, …): refused unless --doppler-token.
 *   code:  the login auth code shape: lowercase words joined by _ or - (4 to 10 words).
 */
export function dopplerShape(value) {
  const v = String(value ?? '').trim()
  if (/^dp\.(?:ct|pt)\./.test(v)) return { kind: 'user', why: 'a Doppler CLI/personal token (dp.ct./dp.pt.), which reads every config' }
  if (/^dp\.[a-z]+\./.test(v)) return { kind: 'token', why: `a Doppler token (${v.slice(0, v.indexOf('.', 3) + 1)}…)` }
  if (/^[a-z]+(?:[_-][a-z]+){3,9}$/.test(v) && v.length <= 80) return { kind: 'code', why: 'a `doppler login` auth code (lowercase words joined by _ or -)' }
  return null
}

/**
 * A temporary Doppler user login in a private config dir. `approve` says what it is for (printed before the
 * browser opens). Returns `{ args, env, close }`: pass `args` (`--scope <tmp>`) and `env` (DOPPLER_CONFIG_DIR)
 * to every doppler call that should use it; `close()` revokes it and deletes the folder (also run on exit
 * and on signals). Throws when the login fails or is not the expected workplace.
 * @param {{ workplace: string, approve: string, log?: (s: string) => void }} opts
 */
export function tempLogin({ workplace, approve, log = (s) => console.error(s) }) {
  if (!workplace) throw new Error('no Doppler workplace configured (fleet.config.json doppler.workplace or DOPPLER_WORKPLACE): the temporary login must be checked against it')
  const tmp = mkdtempSync(join(tmpdir(), 'secret-login-'))
  const configDir = join(tmp, 'config')
  mkdirSync(configDir, { mode: 0o700 })
  const env = { ...process.env, DOPPLER_CONFIG_DIR: configDir }
  for (const k of ['DOPPLER_TOKEN', 'DOPPLER_SCOPE']) delete env[k]
  const args = ['--scope', tmp]
  let loggedIn = false
  let closed = false
  const close = () => {
    if (closed) return
    closed = true
    if (loggedIn) {
      const r = spawnSync('doppler', ['logout', ...args, '--yes'], { encoding: 'utf8', env, stdio: ['ignore', 'ignore', 'pipe'] })
      if (r.status !== 0) log(`WARNING: could not revoke the temporary Doppler login (${firstError(r.stderr)}). Revoke it in Doppler → Tokens.`)
    }
    rmSync(tmp, { recursive: true, force: true })
  }
  // Revoke on every way out, not only Ctrl-C: closing the terminal (SIGHUP) or a kill (SIGTERM) would
  // otherwise leave a user token behind.
  process.on('exit', close)
  for (const [sig, code] of [['SIGINT', 130], ['SIGHUP', 129], ['SIGTERM', 143]]) {
    process.on(sig, () => {
      close()
      process.exit(code)
    })
  }
  try {
    log(`Approve ONE temporary Doppler login in the browser (workplace ${workplace}) to ${approve}. It is revoked before this exits.`)
    // --no-copy: the auth code stays off the clipboard (it once got stored in place of the secret).
    // stdout goes to stderr: the code and URL are for the person, and stdout stays this tool's report.
    loggedIn = true
    // Through login-relay.mjs: it repeats the auth code on its own line and in a notification (#479).
    const relay = join(dirname(fileURLToPath(import.meta.url)), 'login-relay.mjs')
    const login = spawnSync(process.execPath, [relay, 'login', ...args, '--yes', '--no-copy'], { env: { ...env, GUARD_LOGIN_FOR: approve }, stdio: ['inherit', 2, 'inherit'] })
    if (login.status !== 0) throw new Error('doppler login failed or was cancelled.')
    const id = me(tmp, env)
    if (!sameWorkplace(id?.workplace, workplace)) throw new Error(`that login is workplace "${id?.workplace?.name ?? 'none'}", not ${workplace}.`)
    return { args, env, close }
  } catch (error) {
    close()
    throw error
  }
}
