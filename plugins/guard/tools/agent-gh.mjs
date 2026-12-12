#!/usr/bin/env node
/**
 * agent-gh — run `gh` or `git` as the repo's agent GitHub App instead of the human.
 *
 *   agent-gh pr create …            gh as the App (same as `agent-gh gh pr create …`)
 *   agent-gh git push origin feat-x git with the App's token as the only credential
 *   agent-gh status                 setup state, App, installation, permissions, token expiry (no token)
 *   agent-gh setup                  (human, own terminal) install the read-only Doppler token for the App's config
 *
 * Configured per repo in fleet.config.json `github.agentApp`:
 *   {
 *     "name": "my-agent",                                   the App (used in messages and the default scope dir)
 *     "appId": "123456",                                    optional: the App id (not secret); else read from Doppler
 *     "doppler": { "project": "my-agent", "config": "local" },
 *     "secrets": { "privateKey": "MY_AGENT_PRIVATE_KEY",    the PEM key (required)
 *                  "appId": "MY_AGENT_APP_ID",              when appId isn't in the config
 *                  "installationId": "MY_AGENT_INSTALLATION_ID" },  optional; looked up from the repo when absent
 *     "scopeDir": "~/.config/agent-gh/my-agent",            the Doppler scope holding the read-only token
 *     "permissions": { "contents": "write", … },            optional: narrow each token to these permissions
 *     "docs": "path/to/setup.md"                            optional: where the human setup is written up
 *   }
 *
 * The App should be installed on the repo only, without Administration, Environments or Secrets powers, so
 * nothing run through here can approve, merge into a protected branch or change settings. The read-only
 * Doppler service token for its config lives only on the laptop at the scope dir (never in CI, never in the
 * repo's dev config), so no CI job can mint App tokens; this also refuses to run in GitHub Actions.
 *
 * The installation token (1 h, narrowed to this repo) is minted in memory, handed to the child as GH_TOKEN
 * (gh) or through a per-command git credential helper (git), never printed and never put in argv. It is
 * cached for reuse in a 0700 per-user temp dir until 10 minutes before it expires. gh runs with an empty
 * GH_CONFIG_DIR, so the human's keyring login, aliases and extensions are not used; git runs with the
 * human's credential helpers cleared and ssh GitHub URLs rewritten to https, so the human's keychain entry
 * and ssh key are not used either.
 *
 * When the App or its key can't be read this exits 3, "not set up yet". It never falls back to the human's
 * login (that would defeat it): agents then use plain gh/git, which the agent guard still covers.
 */
import { createSign } from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { agentEnvVar, expandHome, firstError, isInteractiveHuman, repoSettings } from './lib/env.mjs'

/** Permissions the App must not have (status exits 2). Workflows is expected and only noted. */
export const RISKY = /^(?:administration|environments|secrets|actions_variables|variables|organization_administration|organization_secrets|members|repository_hooks)$/
const API = 'https://api.github.com'

/** The repo's agent App settings, normalised; null when fleet.config.json has none. */
export function appSettings(settings = repoSettings(), env = process.env, home = homedir()) {
  const a = settings?.github?.agentApp
  if (!a || typeof a !== 'object') return null
  const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null)
  const name = str(a.name) ?? 'agent-app'
  const secrets = a.secrets && typeof a.secrets === 'object' ? a.secrets : {}
  return {
    name,
    appId: str(a.appId) ?? (typeof a.appId === 'number' ? String(a.appId) : null),
    project: str(a.doppler?.project),
    config: str(a.doppler?.config),
    keyName: str(secrets.privateKey),
    appIdName: str(secrets.appId),
    installationName: str(secrets.installationId),
    scopeDir: env.AGENT_GH_DOPPLER_SCOPE || expandHome(str(a.scopeDir) ?? `~/.config/agent-gh/${name}`, home),
    permissions: a.permissions && typeof a.permissions === 'object' ? a.permissions : null,
    docs: str(a.docs),
  }
}

function die(message, code = 1) {
  console.error(`agent-gh: ${message}`)
  process.exit(code)
}

function notSetUp(app, detail) {
  const where = app ? `Doppler ${app.project}/${app.config}` : 'Doppler'
  die(
    `${app ? `the ${app.name} GitHub App` : 'the agent GitHub App'} is not set up yet (${detail}).\n` +
      '  Until it is: use plain gh/git for reads, PRs and feature-branch pushes (the agent guard still covers approve/merge/main/settings).\n' +
      `  Human setup: ${app?.docs ? `${app.docs}; ` : ''}fleet.config.json github.agentApp names the App, ${where} holds its key,\n` +
      '  then `agent-gh setup` in your own terminal installs the read-only token on this laptop.',
    3,
  )
}

/** owner/repo from AGENT_GH_REPO or the origin remote. */
function repoSlug() {
  if (process.env.AGENT_GH_REPO) return process.env.AGENT_GH_REPO
  const r = spawnSync('git', ['remote', 'get-url', 'origin'], { encoding: 'utf8' })
  const m = /github\.com[:/]([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec((r.stdout ?? '').trim())
  if (!m) die('cannot tell the GitHub repo from `git remote get-url origin` (set AGENT_GH_REPO=owner/repo).')
  return `${m[1]}/${m[2]}`
}

/** The App's credentials from Doppler, in memory only. */
function appCredentials(app) {
  if (!app) notSetUp(null, 'no github.agentApp in fleet.config.json')
  if (!app.project || !app.config || !app.keyName) notSetUp(app, 'github.agentApp needs doppler.project, doppler.config and secrets.privateKey')
  if (!app.appId && !app.appIdName) notSetUp(app, 'github.agentApp needs appId or secrets.appId')
  const where = ['--project', app.project, '--config', app.config, '--scope', app.scopeDir]
  const label = `${app.project}/${app.config}`
  const names = spawnSync('doppler', ['secrets', '--only-names', '--json', ...where], { encoding: 'utf8' })
  if (names.error || names.status !== 0) notSetUp(app, `cannot read Doppler ${label} at scope ${app.scopeDir}: ${firstError(names.stderr) || 'run agent-gh setup'}`)
  let present = []
  try {
    const j = JSON.parse(names.stdout)
    present = Array.isArray(j) ? j.map(String) : Object.keys(j)
  } catch {
    present = String(names.stdout).split(/\s+/)
  }
  const needed = [app.keyName, ...(app.appId ? [] : [app.appIdName])]
  const missing = needed.filter((n) => !present.includes(n))
  if (missing.length > 0) notSetUp(app, `missing ${missing.join(', ')} in Doppler ${label}`)
  const wanted = [...needed, ...(app.installationName && present.includes(app.installationName) ? [app.installationName] : [])]
  const r = spawnSync('doppler', ['secrets', 'get', ...wanted, '--json', ...where], { encoding: 'utf8' })
  if (r.status !== 0) notSetUp(app, `reading the App credentials from ${label} failed: ${firstError(r.stderr)}`)
  let j = {}
  try {
    j = JSON.parse(r.stdout)
  } catch {
    notSetUp(app, `unreadable answer from Doppler ${label}`)
  }
  const value = (n) => {
    if (!n) return ''
    const v = j[n]
    return typeof v === 'string' ? v : (v?.computed ?? v?.raw ?? '')
  }
  return {
    appId: app.appId ?? value(app.appIdName).trim(),
    key: value(app.keyName).replace(/\\n/g, '\n'),
    installationId: value(app.installationName).trim(),
  }
}

const b64url = (input) => Buffer.from(input).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_')

/** RS256 App JWT, backdated a minute for clock skew and valid for nine. Takes PKCS#1 or PKCS#8 PEM. */
export function appJwt({ appId, key }, now = Math.floor(Date.now() / 1000)) {
  const body = `${b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${b64url(JSON.stringify({ iat: now - 60, exp: now + 540, iss: String(appId) }))}`
  const signature = createSign('RSA-SHA256').update(body).sign(key)
  return `${body}.${b64url(signature)}`
}

async function github(path, { method = 'GET', auth, body } = {}) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: {
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'user-agent': 'agent-gh',
      authorization: `Bearer ${auth}`,
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  let json = null
  try {
    json = JSON.parse(text)
  } catch {}
  if (!res.ok) throw new Error(`GitHub ${method} ${path}: ${res.status} ${json?.message ?? ''}`.trim())
  return json
}

const cacheDir = () => join(tmpdir(), `agent-gh-${userInfo().uid}`)
const cacheFile = (repo) => join(cacheDir(), `${repo.replace('/', '__')}.json`)

function readCache(repo) {
  try {
    const c = JSON.parse(readFileSync(cacheFile(repo), 'utf8'))
    if (c.token && Date.parse(c.expires_at) - Date.now() > 10 * 60 * 1000) return c
  } catch {}
  return null
}

function writeCache(repo, entry) {
  mkdirSync(cacheDir(), { recursive: true, mode: 0o700 })
  chmodSync(cacheDir(), 0o700)
  const tmp = `${cacheFile(repo)}.${process.pid}`
  writeFileSync(tmp, JSON.stringify(entry), { mode: 0o600 })
  renameSync(tmp, cacheFile(repo))
}

/** @returns {Promise<{ token: string, expires_at: string, permissions: Record<string,string>, installation: string }>} */
async function installationToken(app, repo, { fresh = false } = {}) {
  if (!fresh) {
    const cached = readCache(repo)
    if (cached) return cached
  }
  const creds = appCredentials(app)
  if (!creds.appId || !creds.key.includes('PRIVATE KEY')) notSetUp(app, `the App id or ${app.keyName} is empty or not a PEM key`)
  const jwt = appJwt(creds)
  const installation = creds.installationId || String((await github(`/repos/${repo}/installation`, { auth: jwt })).id)
  const [, name] = repo.split('/')
  const body = { repositories: [name], ...(app.permissions ? { permissions: app.permissions } : {}) }
  const t = await github(`/app/installations/${installation}/access_tokens`, { method: 'POST', auth: jwt, body })
  const entry = { token: t.token, expires_at: t.expires_at, permissions: t.permissions ?? {}, installation }
  writeCache(repo, entry)
  return entry
}

function ghConfigDir() {
  const dir = join(cacheDir(), 'gh-config')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  return dir
}

function run(command, args, env) {
  const child = spawn(command, args, { stdio: 'inherit', env })
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => child.kill(sig))
  child.on('exit', (code, signal) => process.exit(signal ? 1 : (code ?? 1)))
  child.on('error', (e) => die(`${command}: ${e.message}`))
}

function baseEnv(token) {
  const env = { ...process.env, AGENT_GH_AS_APP: '1' }
  for (const n of ['GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN']) delete env[n]
  env.GH_TOKEN = token
  return env
}

/** git config that makes the App token the only GitHub credential for this one command. */
export const GIT_CONFIG = [
  'credential.helper=',
  'credential.https://github.com.helper=',
  'credential.https://gist.github.com.helper=',
  'credential.helper=!f() { test "$1" = get && echo username=x-access-token && echo "password=$AGENT_GH_TOKEN"; }; f',
  'url.https://github.com/.insteadOf=git@github.com:',
  'url.https://github.com/.insteadOf=ssh://git@github.com/',
  'core.askPass=',
]

async function main() {
  let args = process.argv.slice(2)
  if (args.length === 0 || ['-h', '--help', 'help'].includes(args[0])) {
    console.log('usage: agent-gh <gh args…> | agent-gh git <git args…> | agent-gh status | agent-gh setup (human)')
    process.exit(0)
  }
  if (process.env.GITHUB_ACTIONS === 'true') die('refusing to run in GitHub Actions: CI never acts as the agent App.', 2)
  const app = appSettings()
  if (args[0] === 'setup') return setup(app)
  const repo = repoSlug()

  if (args[0] === 'status') {
    const creds = appCredentials(app)
    const jwt = appJwt(creds)
    const info = await github('/app', { auth: jwt })
    const t = await installationToken(app, repo, { fresh: true })
    console.log(`App: ${info.slug} (${info.name}), owner ${info.owner?.login}`)
    console.log(`Installation ${t.installation} → ${repo}; token expires ${t.expires_at}`)
    console.log(`Token permissions: ${Object.entries(t.permissions).map(([k, v]) => `${k}:${v}`).join(', ')}`)
    const risky = Object.keys(t.permissions).filter((k) => RISKY.test(k))
    if (t.permissions.workflows) console.log('Note: workflows:write lets agents propose CI changes; a human review of .github/** is the gate for those.')
    if (risky.length) console.log(`WARNING: the App has ${risky.join(', ')}: remove those permissions (agents must not change settings/secrets/environments).`)
    process.exit(risky.length ? 2 : 0)
  }

  const { token } = await installationToken(app, repo)
  if (args[0] === 'git') {
    const env = { ...baseEnv(token), AGENT_GH_TOKEN: token, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '', SSH_ASKPASS: '' }
    delete env.GH_TOKEN
    return run('git', [...GIT_CONFIG.flatMap((c) => ['-c', c]), ...args.slice(1)], env)
  }
  if (args[0] === 'gh') args = args.slice(1)
  return run('gh', args, { ...baseEnv(token), GH_CONFIG_DIR: ghConfigDir(), GH_PROMPT_DISABLED: '1' })
}

/** Install a pasted read-only service token for the App's Doppler config at the laptop-only scope (human only). */
function setup(app) {
  if (!isInteractiveHuman()) {
    die(`run \`agent-gh setup\` yourself in a terminal (not ${agentEnvVar() ? `from an agent: ${agentEnvVar()} is set` : 'without a TTY'}).`, 2)
  }
  if (!app?.project || !app?.config) notSetUp(app, 'fleet.config.json github.agentApp.doppler names no project/config')
  mkdirSync(app.scopeDir, { recursive: true, mode: 0o700 })
  console.log(`Create a READ-ONLY service token for Doppler ${app.project}/${app.config} (dashboard → project → config → Access → Generate), then paste it.`)
  process.stderr.write(`${app.project}/${app.config} service token: `)
  spawnSync('stty', ['-echo'], { stdio: 'inherit' })
  let token = ''
  try {
    token = spawnSync('sh', ['-c', 'IFS= read -r line && printf %s "$line"'], { stdio: ['inherit', 'pipe', 'inherit'], encoding: 'utf8' }).stdout.trim()
  } finally {
    spawnSync('stty', ['echo'], { stdio: 'inherit' })
    process.stderr.write('\n')
  }
  if (!/^dp\.st\./.test(token)) die('that is not a Doppler service token (dp.st.…); nothing changed.')
  const set = spawnSync('doppler', ['configure', 'set', `token=${token}`, '--scope', app.scopeDir], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  if (set.status !== 0) die(`doppler configure set failed: ${firstError(set.stderr)}`)
  console.log(`Installed at scope ${app.scopeDir}. Check with: agent-gh status`)
  process.exit(0)
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main().catch((error) => die(error instanceof Error ? error.message : String(error)))
