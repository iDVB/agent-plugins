#!/usr/bin/env node
/**
 * secret login — give THIS checkout/worktree a Doppler credential that reaches the repo's dev config only.
 *
 * Agents work in these folders, so the folder never holds the human's Doppler user login (a user token
 * reads every config, prod included). Instead it gets READ-ONLY SERVICE TOKENS:
 *
 *   - <project>/<devConfig> (fleet.config.json `doppler.project` / `doppler.devConfig`), installed as the
 *     folder's scoped Doppler token, so plain `doppler run` / `secret` here read that config only;
 *   - optional (`doppler.appTokens`): one read-only token per app dev config that the repo's deploy specs
 *     name, stored as secrets in <project>/<devConfig> (minted once, shared by every checkout). See
 *     lib/app-tokens.mjs for the config.
 *
 * Minting a service token needs a user session, so the human approves ONE temporary login in the browser.
 * It is scoped to a private temp folder (not this checkout), used only inside this process, and revoked
 * before exit (also on Ctrl-C, SIGHUP, SIGTERM). Or skip it: `--paste` installs a token the human created
 * in the Doppler dashboard (typed without echo).
 *
 *   secret login              mint + install (human, interactive terminal)
 *   secret login --paste      install a pasted <project>/<devConfig> service token
 *   secret login --status     what this folder can read (identities and config names only);
 *                             exit 0 only when it holds no user login and cannot read a prod config
 *   options: --max-age 2160h (default 90 days; 0 = no expiry), --no-app-tokens
 *
 * A user login already scoped to exactly this folder is revoked and replaced. Logins at other scopes (the
 * global one may be another Doppler account) are left alone. Prints identities and names only, never a token.
 */
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { basename } from 'node:path'

import { appConfigs } from './lib/app-tokens.mjs'
import { agentEnvVar, dopplerSettings, firstError, forbiddenConfig, isInteractiveHuman, repoSettings, settingsRoot } from './lib/env.mjs'

const argv = process.argv.slice(2)
const has = (f) => argv.includes(f)
const opt = (f, fallback) => {
  const i = argv.indexOf(f)
  return i === -1 ? fallback : argv[i + 1]
}

function die(message, code = 1) {
  console.error(`secret login: ${message}`)
  process.exit(code)
}

function git(args) {
  const r = spawnSync('git', args, { encoding: 'utf8' })
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed`)
  return r.stdout.trim()
}

/** Run doppler; output captured (never inherited, so a token can't reach the terminal). */
function doppler(args, { input } = {}) {
  return spawnSync('doppler', args, { encoding: 'utf8', input, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] })
}

const errorOf = (r) => firstError(r.stderr || r.stdout)

/** @param {string} scope */
function me(scope) {
  const r = doppler(['me', '--json', '--scope', scope])
  if (r.status !== 0) return null
  try {
    const j = JSON.parse(r.stdout)
    return { type: String(j.type ?? ''), name: j.name ?? '', workplace: { slug: j.workplace?.slug, name: j.workplace?.name, id: j.workplace?.id } }
  } catch {
    return null
  }
}

const isUserToken = (identity) => Boolean(identity) && /^(?:cli|personal|user)$/i.test(identity.type)

/** @param {{ slug?: string, name?: string, id?: string } | undefined} wp @param {string} expected */
const sameWorkplace = (wp, expected) => Boolean(wp) && [wp.slug, wp.name, wp.id].some((v) => v && String(v).toLowerCase() === expected.toLowerCase())

/** Does a token (by its scope) exist for exactly this directory? Reads the CLI config in memory only. */
function tokenScopedExactlyTo(dir) {
  const r = spawnSync('doppler', ['configure', '--all', '--json'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
  if (r.status !== 0) return false
  try {
    return Boolean(JSON.parse(r.stdout)?.[dir]?.token)
  } catch {
    return false
  }
}

/** Secret names in project/config, via the given scope's token; null when it can't read them. */
function names(project, config, scope) {
  const r = doppler(['secrets', '--only-names', '--json', '--project', project, '--config', config, '--scope', scope])
  if (r.status !== 0) return null
  try {
    const j = JSON.parse(r.stdout)
    return Array.isArray(j) ? j.map(String) : Object.keys(j)
  } catch {
    return r.stdout
      .split('\n')
      .map((l) => l.replace(/[│|]/g, ' ').trim())
      .filter((l) => /^[A-Z][A-Z0-9_]*$/.test(l))
  }
}

/** Read a line from the terminal without echo. */
function readHidden(prompt) {
  process.stderr.write(prompt)
  spawnSync('stty', ['-echo'], { stdio: 'inherit' })
  try {
    const r = spawnSync('sh', ['-c', 'IFS= read -r line && printf %s "$line"'], { stdio: ['inherit', 'pipe', 'inherit'], encoding: 'utf8' })
    return r.stdout.trim()
  } finally {
    spawnSync('stty', ['echo'], { stdio: 'inherit' })
    process.stderr.write('\n')
  }
}

/** Point the folder's scope at a service token (replacing an exactly-scoped user login). */
function installScopeToken(root, token) {
  const current = me(root)
  if (isUserToken(current) && tokenScopedExactlyTo(root)) {
    const r = doppler(['logout', '--scope', root, '--yes'])
    console.log(r.status === 0 ? `Revoked the user login that was scoped to ${root}.` : `Could not revoke the old user login (${errorOf(r)}); continuing.`)
  }
  // The value is on doppler's argv for the duration of this call only (local processes, same user).
  const set = doppler(['configure', 'set', `token=${token}`, '--scope', root])
  if (set.status !== 0) throw new Error(`doppler configure set token failed: ${errorOf(set)}`)
  // A project/config left by an old `doppler setup` (maybe a prod config) would fight the service token.
  for (const key of ['enclave.project', 'enclave.config']) doppler(['configure', 'unset', key, '--scope', root])
}

/** Prod/platform configs to probe in --status: the built-in names plus the repo's doppler.forbiddenConfigs. */
const probeConfigs = (settings) => [...new Set(['prd', 'dev-platform', ...(Array.isArray(settings?.doppler?.forbiddenConfigs) ? settings.doppler.forbiddenConfigs : [])])]

function status(root, d, settings) {
  const id = me(root)
  const { project, devConfig, workplace } = d
  console.log(`Folder: ${root}`)
  if (!id) {
    console.log('  Doppler: not logged in here. Run `secret login` in your own terminal.')
    return 1
  }
  const kind = isUserToken(id) ? 'USER LOGIN (reads every config, prod included)' : `service token "${id.name}"`
  const wpOk = !workplace || sameWorkplace(id.workplace, workplace)
  console.log(`  identity: ${kind}, workplace ${id.workplace.name ?? id.workplace.slug}${wpOk ? '' : " — NOT the repo's workplace"}`)
  const devNames = names(project, devConfig, root)
  console.log(`  ${project}/${devConfig}: ${devNames ? `readable (${devNames.length} names)` : 'not readable'}`)
  let reachesProd = false
  for (const config of probeConfigs(settings)) {
    const n = names(project, config, root)
    if (n) reachesProd = true
    console.log(`  ${project}/${config}: ${n ? 'READABLE — this folder can reach prod or platform credentials' : 'no access (good)'}`)
  }
  const apps = d.appTokens ? appConfigs(root, d.appTokens) : []
  if (devNames && apps.length > 0) {
    const missing = apps.filter((a) => !devNames.includes(a.name)).map((a) => a.name)
    console.log(`  app tokens in ${project}/${devConfig}: ${apps.length - missing.length}/${apps.length}${missing.length ? ` (missing: ${missing.join(', ')})` : ''}`)
  }
  return isUserToken(id) || reachesProd ? 2 : 0
}

async function main() {
  const root = git(['rev-parse', '--show-toplevel'])
  const settings = repoSettings(root)
  const d = dopplerSettings(settings)
  const where = settingsRoot(settings) ? `${settingsRoot(settings)}/fleet.config.json` : 'fleet.config.json (none found)'
  if (!d.project) die(`no doppler.project in ${where}: name the Doppler project agents read here (and doppler.devConfig, default "dev").`)
  if (forbiddenConfig(settings).test(d.devConfig)) die(`doppler.devConfig is "${d.devConfig}", which is a prod or platform config; refusing.`)
  const workplace = process.env.DOPPLER_WORKPLACE?.trim() || d.workplace

  if (has('--status')) process.exit(status(root, d, settings))

  if (has('--human') || has('--user')) {
    die("there is no human-login mode: a checkout never holds the human's Doppler user login (it reads prod). For prod secrets use the Doppler dashboard, or a terminal outside any checkout.", 2)
  }

  if (!isInteractiveHuman()) {
    die(`run this yourself in a terminal (not ${agentEnvVar() ? `from an agent: ${agentEnvVar()} is set` : 'without a TTY'}): \`secret login\`. It asks for one browser approval.`, 2)
  }
  if (!workplace) die(`no doppler.workplace in ${where} (or DOPPLER_WORKPLACE): the login must be checked against the repo's workplace.`)

  const maxAge = opt('--max-age', '2160h')
  const ageArgs = maxAge && maxAge !== '0' ? ['--max-age', maxAge] : []
  const tokenLabel = `${d.tokenLabel}-${hostname().split('.')[0]}-${basename(root)}`.toLowerCase().replace(/[^a-z0-9-]+/g, '-')

  if (has('--paste')) {
    console.log(`Create a READ-ONLY service token for ${d.project}/${d.devConfig} in the Doppler dashboard (Access: read), then paste it.`)
    const token = readHidden(`${d.project}/${d.devConfig} service token: `)
    if (!/^dp\.st\./.test(token)) die('that is not a Doppler service token (dp.st.…); nothing changed.')
    installScopeToken(root, token)
    process.exit(status(root, d, settings) === 0 ? 0 : 1)
  }

  // ------------------------------------------------------------ temporary user session
  const tmp = mkdtempSync(`${tmpdir()}/secret-login-`)
  let loggedIn = false
  const cleanup = () => {
    if (loggedIn) {
      const r = doppler(['logout', '--scope', tmp, '--yes'])
      if (r.status !== 0) console.error(`WARNING: could not revoke the temporary login (${errorOf(r)}). Revoke it in Doppler → Tokens.`)
      loggedIn = false
    }
    rmSync(tmp, { recursive: true, force: true })
  }
  // Revoke on every way out, not only Ctrl-C: closing the terminal (SIGHUP) or a kill (SIGTERM) would
  // otherwise leave the CLI token behind (some plans allow only a few).
  for (const [sig, code] of [['SIGINT', 130], ['SIGHUP', 129], ['SIGTERM', 143]]) {
    process.on(sig, () => {
      cleanup()
      process.exit(code)
    })
  }

  try {
    console.log(`Approve ONE temporary Doppler login in the browser (workplace ${workplace}). It is revoked before this exits.`)
    const login = spawnSync('doppler', ['login', '--scope', tmp, '--yes'], { stdio: 'inherit' })
    loggedIn = true
    if (login.status !== 0) throw new Error('doppler login failed or was cancelled.')
    const id = me(tmp)
    if (!sameWorkplace(id?.workplace, workplace)) {
      throw new Error(`that login is workplace "${id?.workplace?.name ?? 'none'}", not ${workplace}. Nothing was installed.`)
    }

    const create = (project, config, name) => {
      const r = doppler(['configs', 'tokens', 'create', name, '--project', project, '--config', config, '--access', 'read', '--plain', ...ageArgs, '--scope', tmp])
      if (r.status !== 0) throw new Error(`creating a ${project}/${config} service token failed: ${errorOf(r)}`)
      const token = r.stdout.trim()
      if (!/^dp\.st\./.test(token)) throw new Error(`unexpected token format from doppler for ${project}/${config}`)
      return token
    }
    // 1. <project>/<devConfig> token for this folder.
    installScopeToken(root, create(d.project, d.devConfig, tokenLabel))
    console.log(`Installed a read-only ${d.project}/${d.devConfig} service token "${tokenLabel}" for ${root}.`)

    // 2. Optional app dev tokens, stored in <project>/<devConfig> (once).
    if (d.appTokens && !has('--no-app-tokens')) {
      const present = new Set(names(d.project, d.devConfig, tmp) ?? [])
      for (const app of appConfigs(root, d.appTokens)) {
        if (present.has(app.name)) continue
        const token = create(app.project, app.config, `${d.tokenLabel}-${app.project}-${app.config}`)
        const set = spawnSync('doppler', ['secrets', 'set', app.name, '--project', d.project, '--config', d.devConfig, '--scope', tmp], {
          input: token,
          encoding: 'utf8',
          stdio: ['pipe', 'ignore', 'pipe'],
        })
        if (set.status !== 0) throw new Error(`storing ${app.name} in ${d.project}/${d.devConfig} failed: ${errorOf(set)}`)
        console.log(`Stored ${app.name} (read-only ${app.project}/${app.config}) in ${d.project}/${d.devConfig}.`)
      }
    }
  } finally {
    cleanup()
  }
  process.exit(status(root, d, settings) === 0 ? 0 : 1)
}

main().catch((error) => die(error instanceof Error ? error.message : String(error)))
