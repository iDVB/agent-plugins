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
 *   - a repo with a Doppler project per service (`doppler.projects`, no repo-wide dev config needed): one
 *     READ-ONLY token per listed project/config, at that pair's `path` folder or at a read scope in this checkout's
 *     git dir; with no `doppler.project` the deploy specs' configs get one each too. See lib/login-plan.mjs.
 *
 * Minting a service token needs a user session, so the human approves ONE temporary login in the browser.
 * It is scoped to a private temp folder (not this checkout), used only inside this process, and revoked
 * before exit (also on Ctrl-C, SIGHUP, SIGTERM). Or skip it: `--paste` installs a token the human created
 * in the Doppler dashboard (typed without echo).
 *
 *   secret login              mint + install (human, interactive terminal)
 *   secret login --paste [P/C]  install a pasted read-only service token (default: the folder's config)
 *   secret login --status     what this folder can read (identities and config names only);
 *                             exit 0 only when it holds no user login and cannot read a prod config
 *   options: --max-age 2160h (default 90 days; 0 = no expiry), --no-app-tokens (no deploy-spec tokens), --no-write-tokens
 *
 * A user login already scoped to exactly this folder is revoked and replaced. Logins at other scopes (the
 * global one may be another Doppler account) are left alone. Prints identities and names only, never a token.
 */
import { spawnSync } from 'node:child_process'
import { hostname } from 'node:os'
import { basename } from 'node:path'

import { existsSync } from 'node:fs'

import { ensureScopeDir, gitDir, me, sameWorkplace, scopesWithTokens, tempLogin } from './lib/doppler-session.mjs'
import { agentEnvVar, dopplerSettings, firstError, forbiddenConfig, isInteractiveHuman, repoSettings, settingsRoot } from './lib/env.mjs'
import { loginPlan } from './lib/login-plan.mjs'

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
  if (isUserToken(current) && scopesWithTokens().has(root)) {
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

/**
 * What this checkout can read: the folder token, each read scope, the stored app tokens and the write tokens.
 * 0 only when every planned token is there, none is a user login, and none reaches a prod/platform config.
 */
function status(root, d, settings, plan) {
  const scoped = scopesWithTokens()
  const configs = probeConfigs(settings)
  let bad = false
  let missing = false
  /** One scope: identity, the target config, and the prod/platform configs of that project (should be no access). */
  const check = (scope, t, what) => {
    const id = me(scope)
    if (!id) {
      missing = true
      console.log(`  ${what} ${t.project}/${t.config}: no token here. Run \`secret login\` in your own terminal.`)
      return null
    }
    const kind = isUserToken(id) ? 'USER LOGIN (reads every config, prod included)' : `service token "${id.name}"`
    const wp = d.workplace || process.env.DOPPLER_WORKPLACE?.trim()
    const wpOk = !wp || sameWorkplace(id.workplace, wp)
    if (isUserToken(id)) bad = true
    const n = names(t.project, t.config, scope)
    if (!n) missing = true
    console.log(`  ${what} ${t.project}/${t.config}: ${n ? `readable (${n.length} names)` : 'not readable'}; ${kind}, workplace ${id.workplace.name ?? id.workplace.slug}${wpOk ? '' : " — NOT the repo's workplace"}`)
    for (const config of configs) {
      if (!names(t.project, config, scope)) continue
      bad = true
      console.log(`    ${t.project}/${config}: READABLE — this scope can reach prod or platform credentials`)
    }
    return n
  }
  console.log(`Folder: ${root}`)
  if (plan.folder) {
    const devNames = check(root, plan.folder, 'folder')
    if (devNames && plan.stored.length > 0) {
      const absent = plan.stored.filter((a) => !devNames.includes(a.name)).map((a) => a.name)
      console.log(`  app tokens in ${plan.folder.project}/${plan.folder.config}: ${plan.stored.length - absent.length}/${plan.stored.length}${absent.length ? ` (missing: ${absent.join(', ')})` : ''}`)
      if (absent.length) missing = true
    }
  } else {
    const id = me(root)
    if (isUserToken(id) && scoped.has(root)) {
      bad = true
      console.log('  folder: USER LOGIN scoped here (reads every config, prod included). Run `secret login` to replace it.')
    } else console.log('  folder: no repo-wide config (doppler.projects only); each service config has its own token below.')
  }
  for (const r of plan.reads) check(r.scope, r, r.path ? `${r.path}/` : 'read')
  if (plan.writes.length > 0) {
    const absent = plan.writes.filter((w) => !scoped.has(w.scope)).map((w) => `${w.project}/${w.config}`)
    console.log(`  dev write tokens (secret set): ${plan.writes.length - absent.length}/${plan.writes.length}${absent.length ? ` (missing: ${absent.join(', ')})` : ''}`)
  }
  return bad ? 2 : missing ? 1 : 0
}

async function main() {
  const root = git(['rev-parse', '--show-toplevel'])
  const settings = repoSettings(root)
  const d = dopplerSettings(settings)
  const where = settingsRoot(settings) ? `${settingsRoot(settings)}/fleet.config.json` : 'fleet.config.json (none found)'
  if (!d.project && d.projects.length === 0) {
    die(`no doppler.project or doppler.projects in ${where}: name the Doppler project agents read here (and doppler.devConfig, default "dev"), or list one project/config per service in doppler.projects.`)
  }
  if (d.project && forbiddenConfig(settings).test(d.devConfig)) die(`doppler.devConfig is "${d.devConfig}", which is a prod or platform config; refusing.`)
  const plan = loginPlan(root, d, settings, { gitDir: gitDir(root) ?? undefined })
  if (has('--no-app-tokens')) {
    const skip = new Set(plan.reads.filter((r) => r.fromSpec).map((r) => `${r.project}/${r.config}`))
    plan.reads = plan.reads.filter((r) => !r.fromSpec)
    plan.writes = plan.writes.filter((w) => !skip.has(`${w.project}/${w.config}`))
  }
  if (plan.refused.length > 0) die(`doppler.projects names a prod or platform config (${plan.refused.map((p) => `${p.project}/${p.config}`).join(', ')}); refusing. List dev configs only.`)
  const workplace = process.env.DOPPLER_WORKPLACE?.trim() || d.workplace

  if (has('--status')) process.exit(status(root, d, settings, plan))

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
  /** Read targets in install order: the folder's config, then each read scope. */
  const readTargets = [...(plan.folder ? [{ ...plan.folder, scope: root, path: '.' }] : []), ...plan.reads]
  /** A git-dir scope is made here; a `path` scope must already be a folder in the checkout. */
  const scopeReady = (t) => {
    if (t.scope === root) return true
    if (!t.path) return ensureScopeDir(t.scope), true
    if (existsSync(t.scope)) return true
    console.log(`Skipped ${t.project}/${t.config}: its path ${t.path} is not a folder in this checkout.`)
    return false
  }

  if (has('--paste')) {
    const pick = opt('--paste', '')
    const t = pick && !pick.startsWith('--') ? readTargets.find((r) => `${r.project}/${r.config}` === pick) : readTargets[0]
    if (!t) die(`nothing to paste for "${pick}": pick one of ${readTargets.map((r) => `${r.project}/${r.config}`).join(', ')}.`)
    console.log(`Create a READ-ONLY service token for ${t.project}/${t.config} in the Doppler dashboard (Access: read), then paste it.`)
    const token = readHidden(`${t.project}/${t.config} service token: `)
    if (!/^dp\.st\./.test(token)) die('that is not a Doppler service token (dp.st.…); nothing changed.')
    if (!scopeReady(t)) process.exit(1)
    installScopeToken(t.scope, token)
    process.exit(status(root, d, settings, plan) === 0 ? 0 : 1)
  }

  // ------------------------------------------------------------ temporary user session
  const approve = plan.folder ? `${plan.folder.project}/${plan.folder.config}` : `${plan.reads.length} service config`
  let session
  try {
    session = tempLogin({ workplace, approve: `mint this checkout's ${approve} service tokens`, log: (m) => console.log(m) })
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
    // 1. Read-only tokens: the folder's config at the folder, each service config at its own scope.
    for (const t of readTargets) {
      if (!scopeReady(t)) continue
      installScopeToken(t.scope, create(t.project, t.config, tokenLabel))
      const at = t.scope === root ? root : t.path ? t.path : "a read scope in this checkout's git dir"
      console.log(`Installed a read-only ${t.project}/${t.config} service token "${tokenLabel}" for ${at}.`)
    }

    // 2. Optional app dev tokens, stored in the folder's dev config (once). Only with doppler.project.
    if (plan.folder && plan.stored.length > 0 && !has('--no-app-tokens')) {
      const { project, config } = plan.folder
      const present = new Set(namesWith(project, config, tmpDoppler) ?? [])
      for (const app of plan.stored) {
        if (present.has(app.name)) continue
        const token = create(app.project, app.config, `${d.tokenLabel}-${app.project}-${app.config}`)
        const set = tmpDoppler(['secrets', 'set', app.name, '--project', project, '--config', config, '--silent'], { input: token, stdio: ['pipe', 'ignore', 'pipe'] })
        if (set.status !== 0) throw new Error(`storing ${app.name} in ${project}/${config} failed: ${errorOf(set)}`)
        console.log(`Stored ${app.name} (read-only ${app.project}/${app.config}) in ${project}/${config}.`)
      }
    }

    // 3. Read/write tokens for the dev configs, one per write scope in this checkout's git dir.
    if (!has('--no-write-tokens')) {
      for (const w of plan.writes) {
        ensureScopeDir(w.scope)
        installScopeToken(w.scope, create(w.project, w.config, `${tokenLabel}-write`, 'read/write'))
        console.log(`Installed a read/write ${w.project}/${w.config} token for \`secret set|create|delete\` (write scope in this checkout's git dir).`)
      }
    }
  } finally {
    session.close()
  }
  process.exit(status(root, d, settings, plan) === 0 ? 0 : 1)
}

main().catch((error) => die(error instanceof Error ? error.message : String(error)))
