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
 *   - READ/WRITE service tokens for <project>/<devConfig> and each of those app dev configs, each installed at
 *     its write scope inside this checkout's git dir (lib/doppler-session.mjs), so `secret set|create|delete`
 *     can write dev configs (after the agent guard's yes/no) while plain `doppler` here stays read-only.
 *     Skip with --no-write-tokens. Prod is never written with a stored token: those writes log in per write.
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
 *   options: --max-age 2160h (default 90 days; 0 = no expiry), --no-app-tokens, --no-write-tokens
 *
 * A user login already scoped to exactly this folder is revoked and replaced. Logins at other scopes (the
 * global one may be another Doppler account) are left alone. Prints identities and names only, never a token.
 */
import { spawnSync } from 'node:child_process'
import { hostname } from 'node:os'
import { basename } from 'node:path'

import { appConfigs } from './lib/app-tokens.mjs'
import { ensureScopeDir, me, sameWorkplace, tempLogin, tokenScopedExactlyTo, writeScope } from './lib/doppler-session.mjs'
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

const isUserToken = (identity) => Boolean(identity) && /^(?:cli|personal|user)$/i.test(identity.type)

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

/** Secret names via a doppler runner (the temporary session); null when it can't read them. */
function namesWith(project, config, run) {
  const r = run(['secrets', '--only-names', '--json', '--project', project, '--config', config])
  if (r.status !== 0) return null
  try {
    const j = JSON.parse(r.stdout)
    return Array.isArray(j) ? j.map(String) : Object.keys(j)
  } catch {
    return null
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

/** Point a scope (the folder, or a write scope) at a service token (replacing an exactly-scoped user login). */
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
  const writes = writeTargets(d, root)
  if (writes.length > 0) {
    const have = writes.filter((w) => w.scope && tokenScopedExactlyTo(w.scope))
    const missing = writes.filter((w) => !have.includes(w)).map((w) => `${w.project}/${w.config}`)
    console.log(`  dev write tokens (secret set): ${have.length}/${writes.length}${missing.length ? ` (missing: ${missing.join(', ')})` : ''}`)
  }
  return isUserToken(id) || reachesProd ? 2 : 0
}

/** The dev configs this checkout gets a read/write token for: the repo's dev config and each app dev config. */
function writeTargets(d, root) {
  const list = [{ project: d.project, config: d.devConfig }, ...(d.appTokens ? appConfigs(root, d.appTokens).map((a) => ({ project: a.project, config: a.config })) : [])]
  const seen = new Set()
  return list
    .filter((t) => !seen.has(`${t.project}/${t.config}`) && seen.add(`${t.project}/${t.config}`))
    .map((t) => ({ ...t, scope: writeScope(t.project, t.config) }))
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
  let session
  try {
    session = tempLogin({ workplace, approve: `mint this checkout's ${d.project}/${d.devConfig} service tokens`, log: (m) => console.log(m) })
  } catch (error) {
    die(`${error instanceof Error ? error.message : String(error)} Nothing was installed.`)
  }
  const tmpDoppler = (args, opts = {}) => spawnSync('doppler', [...args, ...session.args], { encoding: 'utf8', env: session.env, stdio: ['pipe', 'pipe', 'pipe'], ...opts })

  try {
    const create = (project, config, name, access = 'read') => {
      const r = tmpDoppler(['configs', 'tokens', 'create', name, '--project', project, '--config', config, '--access', access, '--plain', ...ageArgs])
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
      const present = new Set(namesWith(d.project, d.devConfig, tmpDoppler) ?? [])
      for (const app of appConfigs(root, d.appTokens)) {
        if (present.has(app.name)) continue
        const token = create(app.project, app.config, `${d.tokenLabel}-${app.project}-${app.config}`)
        const set = tmpDoppler(['secrets', 'set', app.name, '--project', d.project, '--config', d.devConfig, '--silent'], { input: token, stdio: ['pipe', 'ignore', 'pipe'] })
        if (set.status !== 0) throw new Error(`storing ${app.name} in ${d.project}/${d.devConfig} failed: ${errorOf(set)}`)
        console.log(`Stored ${app.name} (read-only ${app.project}/${app.config}) in ${d.project}/${d.devConfig}.`)
      }
    }

    // 3. Read/write tokens for the dev configs, one per write scope in this checkout's git dir.
    if (!has('--no-write-tokens')) {
      for (const w of writeTargets(d, root)) {
        if (!w.scope) continue
        ensureScopeDir(w.scope)
        installScopeToken(w.scope, create(w.project, w.config, `${tokenLabel}-write`, 'read/write'))
        console.log(`Installed a read/write ${w.project}/${w.config} token for \`secret set|create|delete\` (write scope in this checkout's git dir).`)
      }
    }
  } finally {
    session.close()
  }
  process.exit(status(root, d, settings) === 0 ? 0 : 1)
}

main().catch((error) => die(error instanceof Error ? error.message : String(error)))
