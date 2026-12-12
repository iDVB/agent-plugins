#!/usr/bin/env node
/**
 * cred-audit — which credential IDENTITIES are on this machine, and which of them could reach
 * prod or admin powers. Names, types, scopes and accounts only: no value is ever printed (values
 * are read into memory where a type is only knowable from them, e.g. a Doppler token's prefix).
 *
 * "No credential that can change prod exists on the laptop" holds only if this comes back clean.
 * What counts as prod comes from fleet.config.json (`prod.cloudflareAccountIds`, `prod.pulumiBackends`,
 * `dev.cloudflareAccountIds`, `doppler.workplace`, `doppler.project`) and platform.config.json if present.
 * Checks:
 *   Doppler CLI scopes (user login vs service token, workplace, can it read <doppler.project>/prd?)
 *   Pulumi (~/.pulumi/credentials.json accounts), wrangler OAuth/API-token config, cloudflared cert,
 *   gh accounts + scopes, keychain entries for github.com, git credential helpers, ssh keys,
 *   AWS profiles, credential env vars in this shell.
 *
 *   cred-audit [--json]         exit 0 clean, 2 when something can reach prod/admin
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { loadPlatformContext } from '../secret-guard/lib/agent-guard.mjs'
import { dopplerSettings, repoSettings } from './lib/env.mjs'

const HOME = homedir()
/** @type {{ area: string, item: string, detail: string, risk: 'PROD' | 'ADMIN' | 'note' | 'ok' }[]} */
const rows = []
const add = (area, item, detail, risk = 'ok') => rows.push({ area, item, detail, risk })
const sh = (cmd, args, opts = {}) => spawnSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 15000, ...opts })
const have = (cmd) => sh('sh', ['-c', `command -v ${cmd}`]).status === 0
const readJson = (p) => {
  try {
    return JSON.parse(readFileSync(p, 'utf8'))
  } catch {
    return null
  }
}

/** The repo's settings: fleet.config.json (doppler.workplace/project, prod.*, dev.*) plus platform.config.json if present. */
const settings = repoSettings()
const platform = (() => {
  let dir = process.cwd()
  for (let i = 0; i < 40; i++) {
    const p = join(dir, 'platform.config.json')
    if (existsSync(p)) return readJson(p)
    const up = join(dir, '..')
    if (up === dir) break
    dir = up
  }
  return null
})()
const d = dopplerSettings(settings)
const workplace = d.workplace ?? platform?.dopplerWorkplace ?? null
const context = loadPlatformContext(process.cwd())
/** The prod Cloudflare account ids and prod state bucket URLs (guard config prod.* and platform.config.json). */
const prodLane = () => ({ ids: context.prodAccountIds.map((x) => x.toLowerCase()), buckets: context.prodPulumiBackends })
const devAccountIds = () => context.devAccountIds.map((x) => x.toLowerCase())
const bucketOf = (url) => (/^([a-z0-9]+:\/\/[^/?#]*)/i.exec(String(url))?.[1] ?? '').toLowerCase()
/** A state URL in the prod account, or the configured prod state bucket. */
const isProdStateUrl = (url) => {
  const { ids, buckets } = prodLane()
  const u = String(url).toLowerCase()
  return ids.some((id) => u.includes(id)) || buckets.some((b) => bucketOf(b) && bucketOf(b) === bucketOf(u))
}
/** Which lane an S3 endpoint belongs to (an R2 endpoint names its account), from the account id in it. */
const endpointLane = (text) => {
  const t = String(text).toLowerCase()
  if (prodLane().ids.some((id) => t.includes(id))) return 'prod'
  if (devAccountIds().some((id) => t.includes(id))) return 'dev'
  return /r2\.cloudflarestorage\.com/.test(t) ? 'other R2' : null
}
/** A backend URL without anything after `?` but the endpoint host (no keys ride in query strings). */
const redactUrl = (url) => {
  const base = bucketOf(url) || String(url).split('?')[0]
  const host = /[?&]endpoint=(?:https?(?::|%3a)(?:\/\/|%2f%2f))?([^&/%]+)/i.exec(String(url))?.[1]
  return host ? `${base} (endpoint ${host})` : base
}

// ---------------------------------------------------------------- Doppler
function doppler() {
  if (!have('doppler')) return add('doppler', 'cli', 'not installed', 'note')
  const all = sh('doppler', ['configure', '--all', '--json'])
  let scopes = {}
  try {
    scopes = JSON.parse(all.stdout)
  } catch {
    return add('doppler', 'config', 'could not read the CLI config', 'note')
  }
  for (const [scope, conf] of Object.entries(scopes)) {
    const token = typeof conf?.token === 'string' ? conf.token : ''
    if (!token) continue
    const kind = token.startsWith('dp.st.') ? 'service token' : token.startsWith('dp.ct.') ? 'USER login (CLI)' : token.startsWith('dp.pt.') ? 'PERSONAL token' : token.startsWith('dp.sa.') ? 'service account' : 'unknown token type'
    const me = sh('doppler', ['me', '--json', '--scope', scope])
    let wp = '?'
    let name = ''
    try {
      const j = JSON.parse(me.stdout)
      wp = j.workplace?.name ?? j.workplace?.slug ?? '?'
      name = j.name ?? ''
      if (workplace && ![j.workplace?.slug, j.workplace?.name].includes(workplace)) wp += ' (another workplace)'
    } catch {
      wp = me.status === 0 ? '?' : 'token rejected/expired'
    }
    const prd = Boolean(d.project) && sh('doppler', ['secrets', '--only-names', '--project', d.project, '--config', 'prd', '--scope', scope]).status === 0
    const user = /USER|PERSONAL/.test(kind)
    const risk = prd ? 'PROD' : user && !/another workplace|rejected/.test(wp) ? 'ADMIN' : 'ok'
    add('doppler', scope, `${kind}${name ? ` "${name}"` : ''}, workplace ${wp}${prd ? `, CAN READ ${d.project}/prd` : ''}`, risk)
  }
  if (!rows.some((r) => r.area === 'doppler')) add('doppler', 'scopes', 'no tokens configured')
}

// ---------------------------------------------------------------- Pulumi
function pulumi() {
  const p = join(HOME, '.pulumi', 'credentials.json')
  const c = readJson(p)
  if (!c) return add('pulumi', '~/.pulumi/credentials.json', existsSync(p) ? 'unreadable' : 'none')
  // Every lane's state is a DIY backend (R2): a login to the prod state bucket (lanes.prod.pulumiBackend,
  // or any bucket in the prod or state account) is PROD. Pulumi Cloud is retired (2026-11-23; no stack
  // state lives there any more): a stored Pulumi Cloud token is a leftover to log out of and revoke.
  for (const [url, acct] of Object.entries(c.accounts ?? {})) {
    if (isProdStateUrl(url)) {
      add('pulumi', redactUrl(url), `login to the prod state bucket${c.current === url ? ' (current)' : ''}`, 'PROD')
      continue
    }
    const cloud = /^https:\/\/api\.pulumi\.com/.test(url)
    const hasToken = Boolean(acct?.accessToken)
    add(
      'pulumi',
      url,
      `${hasToken ? 'access token stored' : 'no token'}, user ${acct?.username ?? '?'}, orgs ${(acct?.organizations ?? []).join(',') || '?'}${c.current === url ? ' (current)' : ''}${hasToken && cloud ? ', Pulumi Cloud is retired: `pulumi logout --cloud-url https://api.pulumi.com` and revoke the token' : ''}`,
      hasToken ? 'note' : 'ok',
    )
  }
  if (c.current && !(c.accounts ?? {})[c.current]) {
    const prodState = isProdStateUrl(c.current)
    add('pulumi', 'current backend', `${redactUrl(c.current)}${prodState ? ' (the prod state bucket)' : ''}`, prodState ? 'PROD' : /^(?:s3|azblob|gs):/.test(c.current) ? 'note' : 'ok')
  }
  if (rows.some((r) => r.area === 'pulumi' && r.risk === 'PROD')) {
    add('pulumi', 'why', 'a login to a prod state bucket can read and rewrite prod state (CI only)', 'note')
  }
}

// ---------------------------------------------------------------- Cloudflare
function cloudflare() {
  const files = [
    join(HOME, 'Library', 'Preferences', '.wrangler', 'config', 'default.toml'),
    join(HOME, '.wrangler', 'config', 'default.toml'),
    join(HOME, '.config', '.wrangler', 'config', 'default.toml'),
  ]
  let found = false
  for (const f of files) {
    if (!existsSync(f)) continue
    found = true
    const text = readFileSync(f, 'utf8')
    const keys = [...text.matchAll(/^\s*([a-z_]+)\s*=/gm)].map((m) => m[1])
    const oauth = keys.includes('oauth_token') || keys.includes('refresh_token')
    const expiry = /^\s*expiration_time\s*=\s*"([^"]+)"/m.exec(text)?.[1]
    const scopes = /^\s*scopes\s*=\s*\[([^\]]*)\]/m.exec(text)?.[1]?.match(/"[^"]+"/g)?.length
    add(
      'wrangler',
      f.replace(HOME, '~'),
      `${oauth ? 'OAuth login (refresh token renews it; reaches EVERY account the user can, prod included)' : ''}${keys.includes('api_token') ? ' API token stored' : ''}${expiry ? `, access expires ${expiry}` : ''}${scopes ? `, ${scopes} scopes` : ''}` || 'no credentials',
      oauth || keys.includes('api_token') ? 'PROD' : 'ok',
    )
  }
  if (!found) add('wrangler', 'config', 'no wrangler login')
  const cert = join(HOME, '.cloudflared', 'cert.pem')
  if (existsSync(cert)) add('cloudflared', '~/.cloudflared/cert.pem', 'account login certificate (tunnel/DNS management for its zone)', 'PROD')
  for (const n of ['CLOUDFLARE_API_TOKEN', 'CF_API_TOKEN', 'CLOUDFLARE_API_KEY']) if (process.env[n]) add('env', n, 'set in this shell', 'PROD')
}

// ---------------------------------------------------------------- GitHub
function github() {
  if (have('gh')) {
    const j = sh('gh', ['auth', 'status', '--json', 'hosts'])
    let parsed = null
    try {
      parsed = JSON.parse(j.stdout)
    } catch {}
    if (parsed?.hosts) {
      for (const [host, accounts] of Object.entries(parsed.hosts)) {
        for (const a of accounts) {
          const scopes = String(a.scopes ?? '')
          const admin = /\b(?:repo|workflow|admin:\w+|delete_repo|write:org)\b/.test(scopes)
          add('gh', `${host} ${a.login}`, `${a.state}${a.active ? ', active' : ''}, token in ${a.tokenSource}, scopes: ${scopes || 'n/a'}`, admin ? 'ADMIN' : 'ok')
        }
      }
    } else {
      // Older gh: the text form masks the token.
      const text = `${j.stdout}${j.stderr}`
      const t = sh('gh', ['auth', 'status'])
      for (const m of `${t.stdout}${t.stderr}`.matchAll(/Logged in to (\S+) account (\S+) \(([^)]+)\)[\s\S]*?Token scopes: ([^\n]*)/g)) {
        add('gh', `${m[1]} ${m[2]}`, `token in ${m[3]}, scopes: ${m[4]}`, /repo|workflow|admin/.test(m[4]) ? 'ADMIN' : 'ok')
      }
      if (!rows.some((r) => r.area === 'gh')) add('gh', 'auth', text.includes('not logged') ? 'not logged in' : 'unknown', 'note')
    }
  }
  if (process.platform === 'darwin') {
    for (const [kind, service] of [
      ['find-internet-password', 'github.com'],
      ['find-generic-password', 'gh:github.com'],
    ]) {
      const r = sh('security', [kind, '-s', service])
      if (r.status !== 0) continue
      const acct = /"acct"<blob>="([^"]*)"/.exec(r.stdout)?.[1] ?? '?'
      add('keychain', `${kind === 'find-internet-password' ? 'internet' : 'generic'} ${service}`, `entry for account ${acct}`, 'ADMIN')
    }
  }
  const helpers = sh('git', ['config', '--global', '--get-regexp', '^credential\\..*helper$|^credential\\.helper$'])
  for (const line of helpers.stdout.split('\n').filter(Boolean)) add('git', line.split(' ')[0], `helper: ${line.slice(line.indexOf(' ') + 1)}`, 'note')
  const sshDir = join(HOME, '.ssh')
  if (existsSync(sshDir)) {
    const pubs = readdirSync(sshDir).filter((f) => f.endsWith('.pub'))
    if (pubs.length) add('ssh', '~/.ssh', `${pubs.length} key(s): ${pubs.join(', ')} (push access if registered on GitHub)`, 'note')
  }
  for (const n of ['GH_TOKEN', 'GITHUB_TOKEN']) if (process.env[n]) add('env', n, 'set in this shell', 'ADMIN')
}

// ---------------------------------------------------------------- AWS & env
function others() {
  const aws = join(HOME, '.aws', 'credentials')
  if (existsSync(aws)) {
    const profiles = [...readFileSync(aws, 'utf8').matchAll(/^\[([^\]]+)\]/gm)].map((m) => m[1])
    add('aws', '~/.aws/credentials', `profiles: ${profiles.join(', ')}`, profiles.length ? 'ADMIN' : 'ok')
  }
  for (const n of ['PULUMI_ACCESS_TOKEN', 'DOPPLER_TOKEN', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY']) if (process.env[n]) add('env', n, 'set in this shell', n.startsWith('DOPPLER') ? 'note' : 'PROD')
  r2Keys()
}

// ---------------------------------------------------------------- R2 (S3) keys for the state buckets
/**
 * An R2 key reaches the bucket of the account whose endpoint it is configured with. Only endpoint
 * settings and section names are read (never a key id or secret): ~/.aws/config + credentials
 * (`endpoint_url`, also under `s3 =`), rclone remotes (`endpoint`), AWS_ENDPOINT_URL(_S3), and the
 * PULUMI_BACKEND_URL in this shell. A key stored with no endpoint can't be placed and is a note.
 */
function r2Keys() {
  const sections = (path) => {
    if (!existsSync(path)) return []
    const out = []
    let cur = null
    for (const line of readFileSync(path, 'utf8').split('\n')) {
      const h = /^\s*\[([^\]]+)\]/.exec(line)
      if (h) out.push((cur = { name: h[1].trim(), endpoint: '', hasKey: false }))
      else if (cur && /^\s*endpoint(?:_url)?\s*=/i.test(line)) cur.endpoint += ` ${line.split('=').slice(1).join('=').trim()}`
      else if (cur && /^\s*(?:aws_access_key_id|access_key_id)\s*=\s*\S/i.test(line)) cur.hasKey = true
    }
    return out
  }
  const files = [
    ['~/.aws/config', join(HOME, '.aws', 'config')],
    ['~/.aws/credentials', join(HOME, '.aws', 'credentials')],
    ['~/.config/rclone/rclone.conf', join(HOME, '.config', 'rclone', 'rclone.conf')],
  ]
  const byName = new Map()
  for (const [label, path] of files) {
    for (const s of sections(path)) {
      const name = s.name.replace(/^profile\s+/, '')
      const e = byName.get(name) ?? { name, endpoint: '', hasKey: false, where: new Set() }
      e.endpoint += s.endpoint
      e.hasKey ||= s.hasKey
      e.where.add(label)
      byName.set(name, e)
    }
  }
  for (const e of byName.values()) {
    const lane = endpointLane(e.endpoint)
    if (lane === 'prod') add('r2', `${[...e.where].join(' + ')} [${e.name}]`, `S3 endpoint is the prod Cloudflare account${e.hasKey ? ', key stored' : ''}: it can reach the prod state bucket`, 'PROD')
    else if (lane) add('r2', `${[...e.where].join(' + ')} [${e.name}]`, `S3 endpoint is the ${lane} account${e.hasKey ? ', key stored' : ''}`, lane === 'dev' ? 'ok' : 'note')
  }
  for (const n of ['AWS_ENDPOINT_URL', 'AWS_ENDPOINT_URL_S3', 'PULUMI_BACKEND_URL']) {
    const v = process.env[n]
    if (!v) continue
    const prod = endpointLane(v) === 'prod' || (n === 'PULUMI_BACKEND_URL' && isProdStateUrl(v))
    add('env', n, `set in this shell${prod ? ': the prod account / prod state bucket' : ''}`, prod ? 'PROD' : 'note')
  }
}

doppler()
pulumi()
cloudflare()
github()
others()

if (process.argv.includes('--json')) {
  console.log(JSON.stringify(rows, null, 2))
} else {
  const w = Math.max(...rows.map((r) => `${r.area} ${r.item}`.length), 10)
  for (const r of rows) console.log(`${r.risk === 'ok' ? '  ok ' : r.risk === 'note' ? ' note' : r.risk.padStart(5)}  ${`${r.area} ${r.item}`.padEnd(w)}  ${r.detail}`)
  const bad = rows.filter((r) => r.risk === 'PROD' || r.risk === 'ADMIN')
  console.log(
    bad.length
      ? `\n${bad.length} credential(s) on this machine can reach prod or admin powers. Agents run as this OS user, so they can use them; see the guard README "cred-audit".`
      : '\nClean: nothing on this machine reaches prod or admin.',
  )
}
process.exit(rows.some((r) => r.risk === 'PROD' || r.risk === 'ADMIN') ? 2 : 0)
