#!/usr/bin/env node
/**
 * secret — the sanctioned way for a person or an agent to work with Doppler secrets.
 *
 * Every violation a repo sees comes from a legitimate need: prove a token works, see which secrets
 * exist, debug a 401. A control that only forbids gets routed around, so each of those needs has an
 * answer here that never emits a value.
 *
 *   secret ls [--project P] [--config C]     names only
 *   secret check NAME [...]                  exists / empty / length / fingerprint
 *   secret fingerprint NAME [...]            sha256:<12 hex>, to compare across configs
 *   secret diff --config A --config B        which names differ, and which values differ
 *   secret run -- <command>                  doppler run with output filtered
 *   secret verify NAME --as <provider>       call the provider, report valid/invalid
 *   secret whoami                            Doppler identity and scope, no token
 *   secret export P/C NAME --to <vendor>     publish via a reference key (repo config `doppler.export`)
 *   secret set NAME --from-clipboard         clipboard → Doppler (stdin), prints SET + len + fingerprint
 *   secret create NAME --generate kek|token  set, but only when Doppler read the config and NAME is absent
 *   secret login [--paste | --status]        this folder's read-only Doppler service token (login.mjs)
 *
 * Defaults come from the repo's fleet.config.json `doppler` block: `project` (else $DOPPLER_PROJECT, else
 * the folder's own Doppler setup) and `devConfig` (default `dev`).
 *
 * The one rule this file must never break: a secret value may live in memory, may be handed to a child
 * process, and may be hashed, but it is never written to stdout, stderr, a file, an argv, or an env var of
 * anything that prints.
 */
import { createHash, randomBytes } from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { agentEnvVar, dopplerSettings, firstError, forbiddenConfig, isCI, isInteractiveHuman, repoSettings } from './lib/env.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const REDACTOR = join(HERE, '..', 'secret-guard', 'redact.mjs')
const SETTINGS = repoSettings()
const DOPPLER = dopplerSettings(SETTINGS)
const FORBIDDEN = forbiddenConfig(SETTINGS)

const argv = process.argv.slice(2)
const cmd = argv.shift()

function die(msg, code = 1) {
  console.error(msg)
  process.exit(code)
}

function flag(name, fallback) {
  const i = argv.indexOf(`--${name}`)
  if (i === -1) return fallback
  const v = argv[i + 1]
  argv.splice(i, 2)
  return v ?? fallback
}

function allFlags(name) {
  const out = []
  for (;;) {
    const i = argv.indexOf(`--${name}`)
    if (i === -1) break
    out.push(argv[i + 1])
    argv.splice(i, 2)
  }
  return out
}

const takeBool = (name) => {
  const i = argv.indexOf(`--${name}`)
  if (i === -1) return false
  argv.splice(i, 1)
  return true
}

// ------------------------------------------------------------------------ login (own script)
if (cmd === 'login') {
  const r = spawnSync(process.execPath, [join(HERE, 'login.mjs'), ...argv], { stdio: 'inherit' })
  process.exit(r.status ?? 1)
}

/** `--project P --config C`, leaving out what is unset (the folder's Doppler setup decides). */
const where = (project, config) => [...(project ? ['--project', project] : []), ...(config ? ['--config', config] : [])]
/** `P/C` for messages. */
const label = (project, config) => (project || config ? `${project ?? '(folder)'}/${config ?? '(folder)'}` : "this folder's Doppler config")

/**
 * Read a value into memory. Never returned to a caller that prints.
 * `missing` is true only when Doppler read the config and says the name isn't in it. Any other failure (no access,
 * network, wrong token) is not "missing": treating it as missing is how a create-if-absent overwrites a live secret.
 */
const NOT_FOUND = /Could not find requested secret/i
function getValue(name, project, config) {
  const r = spawnSync('doppler', ['secrets', 'get', name, '--plain', ...where(project, config)], { encoding: 'utf8' })
  if (r.error) return { ok: false, missing: false, error: `doppler did not run (${r.error.code ?? r.error.message})` }
  if (r.status !== 0) {
    const stderr = (r.stderr || '').trim()
    return { ok: false, missing: NOT_FOUND.test(stderr), error: firstError(stderr) }
  }
  return { ok: true, value: r.stdout.replace(/\n$/, '') }
}

/** One status line for a read that failed: MISSING (read fine, not there) or UNKNOWN (couldn't read). */
const readFailure = (name, project, config, got) =>
  got.missing ? `${name}: MISSING  (${label(project, config)})` : `${name}: UNKNOWN  (${label(project, config)})  could not read: ${got.error || 'doppler failed'}`

function describe(value) {
  if (value === '') return { state: 'EMPTY', length: 0 }
  return {
    state: 'SET',
    length: value.length,
    last4: value.length >= 8 ? value.slice(-4) : null,
    fingerprint: `sha256:${createHash('sha256').update(value).digest('hex').slice(0, 12)}`,
  }
}

/**
 * Locally (not CI) prod configs (`prd`, `prd_*`, `prod`, `production`), `dev-platform` and the repo's
 * `doppler.forbiddenConfigs` are refused unless a human at an interactive terminal runs this outside an agent
 * harness. Agents work on dev configs only; their Doppler token can't read prod anyway, this just says so.
 */
function refuseLocalProd(project, config) {
  if (!config || !FORBIDDEN.test(config) || isCI() || isInteractiveHuman()) return
  const who = agentEnvVar() ? `an agent shell (${agentEnvVar()} is set)` : 'a non-interactive shell'
  die(
    `secret: refusing ${label(project, config)} from ${who}. Prod and platform configs are human/CI only;\n` +
      `agents use ${project ?? 'the project'}/${defaultConfig(project) ?? DOPPLER.devConfig}. Ask the human to run this in their own terminal.`,
  )
}

/** Default config: the dev config for the repo's project (or any project), unless the env names one. */
function defaultConfig(project) {
  if (process.env.DOPPLER_CONFIG) return process.env.DOPPLER_CONFIG
  return project ? DOPPLER.devConfig : null
}

function target() {
  const project = flag('project', process.env.DOPPLER_PROJECT || DOPPLER.project) || null
  const config = flag('config', defaultConfig(project)) || null
  refuseLocalProd(project, config)
  return { project, config }
}

function runDoppler(args, { quiet = false } = {}) {
  const r = spawnSync('doppler', args, { encoding: 'utf8' })
  if (r.status !== 0 && !quiet) die(`doppler ${args[0]} failed: ${firstError(r.stderr)}`)
  return r
}

/** Secret names from `doppler secrets --only-names` (table or JSON). */
function namesIn(project, config) {
  return runDoppler(['secrets', '--only-names', ...where(project, config)])
    .stdout.split('\n')
    .map((l) => l.replace(/[│|]/g, ' ').trim())
    .filter((l) => /^[A-Z][A-Z0-9_]*$/.test(l))
}

// ------------------------------------------------------------------------ set, create
// Token handoff: the agent fills a dashboard's token form and stops before Create; the human clicks
// Create and copies the token; then this reads the clipboard in-process and hands it to `doppler
// secrets set` on stdin. The value is never printed, never an argv element, and never seen by the agent
// that ran the command. The agent guard refuses every other clipboard read (pbpaste, osascript, xclip…).
//
// `create` is `set` that never overwrites: it writes only when Doppler read the config and the name isn't
// there. It can also generate the value itself (--generate kek|token), so a new key never passes through
// the clipboard, a pipe or the screen.

/** The clipboard as a value (trailing newline dropped), plus notes on its shape. Dies when empty. */
function readClipboard(verb) {
  const clip = spawnSync('pbpaste', [], { stdio: ['ignore', 'pipe', 'ignore'] })
  if (clip.error || clip.status !== 0) die(`secret ${verb}: could not read the clipboard (pbpaste failed; macOS only). Nothing was written.`)
  const value = clip.stdout.toString('utf8').replace(/\r?\n$/, '')
  if (value.trim() === '') die(`secret ${verb}: the clipboard is empty. Copy the value, then run this again. Nothing was written.`)
  const notes = []
  if (/[\r\n]/.test(value)) notes.push('multi-line')
  else if (/\s/.test(value)) notes.push('contains spaces: check you copied only the token')
  return { value, notes }
}

/** Writes value to Doppler on stdin, reads it back, compares fingerprints, prints SET + len + fingerprint. */
function storeValue(verb, name, project, config, value, { source, from = 'clipboard', notes = [], retryNote = '' }) {
  const w = spawnSync('doppler', ['secrets', 'set', name, ...where(project, config), '--silent'], {
    input: value,
    stdio: ['pipe', 'ignore', 'pipe'],
  })
  if (w.error || w.status !== 0) {
    // Scrub the value literally before the shape-based redactor, so even a value with no
    // credential shape cannot come back out through doppler's error text.
    let err = (w.stderr || Buffer.alloc(0)).toString('utf8')
    for (const piece of [value, ...value.split(/\r?\n/)].filter((p) => p.length >= 4)) err = err.split(piece).join(from === 'clipboard' ? '«REDACTED:CLIPBOARD»' : '«REDACTED:VALUE»')
    const filtered = spawnSync('node', [REDACTOR], { input: err, encoding: 'utf8' })
    console.error(`secret ${verb}: doppler secrets set failed for ${name} in ${label(project, config)}.`)
    if ((filtered.stdout || '').trim()) console.error(filtered.stdout.trimEnd())
    die(retryNote || 'Nothing was confirmed written.')
  }
  const want = describe(value)
  const got = getValue(name, project, config)
  const back = got.ok ? describe(got.value) : null
  if (!back || back.state !== 'SET') die(`secret ${verb}: ${name} did not read back as SET in ${label(project, config)}. ${retryNote}`.trimEnd())
  if (back.fingerprint !== want.fingerprint) {
    die(`secret ${verb}: ${name} read back as ${back.fingerprint}, not the ${from === 'clipboard' ? "clipboard's" : "generated value's"} ${want.fingerprint}. ${retryNote}`.trimEnd())
  }
  console.log(`${name}: SET  len=${back.length}  ${back.fingerprint}  (${label(project, config)}, ${source}${notes.length ? `; ${notes.join(', ')}` : ''})`)
}

function clearClipboard(keep) {
  if (keep) return console.log('clipboard kept (--keep-clipboard)')
  const c = spawnSync('pbcopy', [], { input: '', stdio: ['pipe', 'ignore', 'ignore'] })
  console.log(c.status === 0 ? 'clipboard cleared' : 'could not clear the clipboard; clear it with: pbcopy < /dev/null')
}

/** A secret name, or die. Doppler names are UPPER_SNAKE; refusing anything else also refuses NAME=value (a value in argv). */
function secretName(verb, name) {
  if (!/^[A-Z_][A-Z0-9_]*$/.test(name)) die(`secret ${verb}: "${name}" is not a secret name (A-Z, 0-9, _). Nothing was written.`)
  if (name.startsWith('DOPPLER_')) die(`secret ${verb}: ${name} is a Doppler-reserved name. Nothing was written.`)
  return name
}

/** Generated values: kek = a keyring entry (k1:<base64url of 32 bytes>); token = 32 random bytes, base64url. */
const GENERATORS = {
  kek: () => `k1:${randomBytes(32).toString('base64url')}`,
  token: () => randomBytes(32).toString('base64url'),
}

if (cmd === 'set') {
  const USAGE = 'usage: secret set NAME [--project P] [--config C] --from-clipboard [--keep-clipboard]'
  const fromClipboard = takeBool('from-clipboard')
  const keepClipboard = takeBool('keep-clipboard')
  if (argv.some((a) => /^--(?:project|config)$/.test(a) && (argv[argv.indexOf(a) + 1] ?? '-').startsWith('-'))) die(USAGE)
  const { project, config } = target()
  const names = argv.filter((a) => !a.startsWith('-'))
  if (names.length !== 1 || argv.some((a) => a.startsWith('-'))) die(USAGE)
  if (!fromClipboard) die(`${USAGE}\n--from-clipboard is the only value source: a value never goes on the command line.`)
  const name = secretName('set', names[0])
  const { value, notes } = readClipboard('set')
  const retryNote = 'The clipboard was left as is so you can retry; clear it with: pbcopy < /dev/null'
  storeValue('set', name, project, config, value, { source: 'from the clipboard', notes, retryNote })
  clearClipboard(keepClipboard)
  process.exit(0)
}

if (cmd === 'create') {
  const USAGE = 'usage: secret create NAME [--project P] [--config C] (--generate kek|token | --from-clipboard [--keep-clipboard])'
  const fromClipboard = takeBool('from-clipboard')
  const keepClipboard = takeBool('keep-clipboard')
  const gi = argv.indexOf('--generate')
  const generate = gi === -1 ? undefined : (argv.splice(gi, 2)[1] ?? '')
  if (argv.some((a) => /^--(?:project|config)$/.test(a) && (argv[argv.indexOf(a) + 1] ?? '-').startsWith('-'))) die(USAGE)
  const { project, config } = target()
  const names = argv.filter((a) => !a.startsWith('-'))
  if (names.length !== 1 || argv.some((a) => a.startsWith('-'))) die(USAGE)
  if (fromClipboard === (generate !== undefined)) die(`${USAGE}\nGive exactly one value source: --generate kek|token, or --from-clipboard.`)
  if (generate !== undefined && !Object.hasOwn(GENERATORS, generate)) die(`secret create: --generate takes kek or token (got "${generate}"). Nothing was written.`)
  const name = secretName('create', names[0])

  // Absent only when Doppler read the config and says so. Anything else stops before a value exists.
  const before = getValue(name, project, config)
  if (before.ok) {
    const d = describe(before.value)
    const state = d.state === 'SET' ? `SET  len=${d.length}  ${d.fingerprint}` : d.state
    die(`secret create: ${name} already exists in ${label(project, config)} (${state}): not overwriting. Nothing was written.`)
  }
  if (!before.missing) {
    die(`secret create: could not read ${label(project, config)} (${before.error || 'doppler failed'}), so it can't tell whether ${name} exists. Nothing was written.`, 2)
  }

  if (generate !== undefined) {
    storeValue('create', name, project, config, GENERATORS[generate](), { source: `generated ${generate}`, from: 'generated' })
  } else {
    const { value, notes } = readClipboard('create')
    const retryNote = 'The clipboard was left as is; clear it with: pbcopy < /dev/null'
    storeValue('create', name, project, config, value, { source: 'from the clipboard', notes, retryNote })
    clearClipboard(keepClipboard)
  }
  process.exit(0)
}

// ------------------------------------------------------------------------------ ls
if (cmd === 'ls' || cmd === 'list') {
  const { project, config } = target()
  const r = runDoppler(['secrets', '--only-names', ...where(project, config)])
  process.stdout.write(r.stdout)
  process.exit(0)
}

// --------------------------------------------------------------------------- check
if (cmd === 'check') {
  // last4 is a real, if small, disclosure: a fingerprint answers "same value?" without revealing any of it,
  // so last4 is opt-in rather than the default.
  const showLast4 = takeBool('last4')
  const { project, config } = target()
  const names = argv.filter((a) => !a.startsWith('--'))
  if (names.length === 0) die('usage: secret check NAME [NAME...] [--project P] [--config C]')
  // Exit 0 = all SET; 1 = some MISSING or EMPTY (read fine); 2 = some UNKNOWN (couldn't read: never treat as absent).
  let bad = 0
  let unknown = 0
  for (const name of names) {
    const got = getValue(name, project, config)
    if (!got.ok) {
      console.log(readFailure(name, project, config, got))
      if (got.missing) bad += 1
      else unknown += 1
      continue
    }
    const d = describe(got.value)
    if (d.state === 'EMPTY') {
      console.log(`${name}: EMPTY  (${label(project, config)})`)
      bad += 1
      continue
    }
    const tail = showLast4 && d.last4 ? `  last4=…${d.last4}` : ''
    console.log(`${name}: SET  len=${d.length}  ${d.fingerprint}${tail}  (${label(project, config)})`)
  }
  process.exit(unknown > 0 ? 2 : bad > 0 ? 1 : 0)
}

// --------------------------------------------------------------------- fingerprint
if (cmd === 'fingerprint' || cmd === 'fp') {
  const { project, config } = target()
  const names = argv.filter((a) => !a.startsWith('--'))
  if (names.length === 0) die('usage: secret fingerprint NAME [NAME...]')
  for (const name of names) {
    const got = getValue(name, project, config)
    console.log(got.ok ? `${name}: ${describe(got.value).fingerprint ?? 'empty'}` : got.missing ? `${name}: MISSING` : `${name}: UNKNOWN (could not read)`)
  }
  process.exit(0)
}

// ---------------------------------------------------------------------------- diff
if (cmd === 'diff') {
  const project = flag('project', process.env.DOPPLER_PROJECT || DOPPLER.project) || null
  const configs = allFlags('config')
  if (configs.length !== 2) die('usage: secret diff [--project P] --config A --config B')
  const [a, b] = configs
  refuseLocalProd(project, a)
  refuseLocalProd(project, b)
  const na = new Set(namesIn(project, a))
  const nb = new Set(namesIn(project, b))
  for (const n of [...na].filter((x) => !nb.has(x))) console.log(`only in ${a}: ${n}`)
  for (const n of [...nb].filter((x) => !na.has(x))) console.log(`only in ${b}: ${n}`)
  for (const n of [...na].filter((x) => nb.has(x))) {
    const va = getValue(n, project, a)
    const vb = getValue(n, project, b)
    if (!va.ok || !vb.ok) continue
    if (va.value !== vb.value) console.log(`differs: ${n}  (${a}=${describe(va.value).fingerprint} ${b}=${describe(vb.value).fingerprint})`)
  }
  process.exit(0)
}

// ----------------------------------------------------------------------------- run
if (cmd === 'run') {
  const sep = argv.indexOf('--')
  if (sep === -1) die('usage: secret run [--project P] [--config C] -- <command...>')
  const after = argv.slice(sep + 1)
  const before = argv.slice(0, sep)
  argv.length = 0
  argv.push(...before)
  const { project, config } = target()
  if (after.length === 0) die('secret run: nothing to run after --')

  // doppler injects; the redactor guarantees that whatever the child prints about its own
  // configuration cannot carry a value back out.
  const child = spawn('doppler', ['run', ...where(project, config), '--', ...after], {
    stdio: ['inherit', 'pipe', 'pipe'],
  })
  for (const stream of ['stdout', 'stderr']) {
    const filter = spawn('node', [REDACTOR], { stdio: ['pipe', stream === 'stdout' ? 'inherit' : 'pipe', 'inherit'] })
    if (stream === 'stderr') filter.stdout.pipe(process.stderr)
    child[stream].pipe(filter.stdin)
  }
  child.on('exit', (code, signal) => process.exit(signal ? 1 : (code ?? 1)))
  process.on('SIGINT', () => child.kill('SIGINT'))
} else if (cmd === 'verify') {
  // ------------------------------------------------------------------------- verify
  const USAGE = 'usage: secret verify NAME --as cloudflare|slack|pulumi|github|aws|r2 [--project P] [--config C]\n' + '       secret verify NAME --as r2 --key-id ID_NAME --bucket B --account-id <32 hex>'
  const as = flag('as', '')
  const keyIdName = flag('key-id', '')
  const bucket = flag('bucket', '')
  const accountId = flag('account-id', '')
  const { project, config } = target()
  const name = argv.filter((a) => !a.startsWith('--'))[0]
  if (!name || !as) die(USAGE)
  if (as === 'r2' && (!/^[A-Z_][A-Z0-9_]*$/.test(keyIdName) || !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket) || !/^[0-9a-f]{32}$/i.test(accountId))) die(USAGE)
  const got = getValue(name, project, config)
  if (!got.ok) die(readFailure(name, project, config, got), got.missing ? 1 : 2)

  // The value goes into the child's environment only. It is never an argv element,
  // because argv is visible in `ps` to every process on the machine.
  const env = { ...process.env, SECRET_VALUE: got.value }
  if (as === 'r2') {
    // NAME is the R2 secret access key; --key-id names the access key id in the same config.
    const keyId = getValue(keyIdName, project, config)
    if (!keyId.ok) die(readFailure(keyIdName, project, config, keyId), keyId.missing ? 1 : 2)
    delete env.AWS_PROFILE
    delete env.AWS_SESSION_TOKEN
    Object.assign(env, { SECRET_KEY_ID: keyId.value, SECRET_BUCKET: bucket, SECRET_ACCOUNT_ID: accountId.toLowerCase() })
  }
  // Cloudflare user tokens verify at /user/tokens/verify; account tokens only at /accounts/<id>/tokens/verify.
  // Try the user endpoint, then the account one when CLOUDFLARE_ACCOUNT_ID (an identifier) is in the same config.
  if (as === 'cloudflare') {
    const account = getValue('CLOUDFLARE_ACCOUNT_ID', project, config)
    if (account.ok) env.SECRET_CF_ACCOUNT = account.value
  }
  const probes = {
    cloudflare: ['sh', '-c', 'c=$(curl -sS -o /dev/null -w "%{http_code}" -H "Authorization: Bearer $SECRET_VALUE" https://api.cloudflare.com/client/v4/user/tokens/verify); if [ "$c" != 200 ] && [ -n "$SECRET_CF_ACCOUNT" ]; then c=$(curl -sS -o /dev/null -w "%{http_code}" -H "Authorization: Bearer $SECRET_VALUE" "https://api.cloudflare.com/client/v4/accounts/$SECRET_CF_ACCOUNT/tokens/verify"); fi; printf %s "$c"'],
    slack: ['sh', '-c', 'curl -sS -o /dev/null -w "%{http_code}" -H "Authorization: Bearer $SECRET_VALUE" https://slack.com/api/auth.test'],
    github: ['sh', '-c', 'curl -sS -o /dev/null -w "%{http_code}" -H "Authorization: Bearer $SECRET_VALUE" https://api.github.com/user'],
    pulumi: ['sh', '-c', 'curl -sS -o /dev/null -w "%{http_code}" -H "Authorization: token $SECRET_VALUE" https://api.pulumi.com/api/user'],
    aws: ['sh', '-c', 'AWS_SECRET_ACCESS_KEY=$SECRET_VALUE aws sts get-caller-identity >/dev/null 2>&1 && echo 200 || echo 401'],
    // lists at most one object in the bucket with that key pair: proves the key reaches the bucket
    r2: ['sh', '-c', 'AWS_ACCESS_KEY_ID=$SECRET_KEY_ID AWS_SECRET_ACCESS_KEY=$SECRET_VALUE aws s3api list-objects-v2 --bucket "$SECRET_BUCKET" --max-keys 1 --region auto --endpoint-url "https://$SECRET_ACCOUNT_ID.r2.cloudflarestorage.com" >/dev/null 2>&1 && echo 200 || echo 403'],
  }
  const probe = probes[as]
  if (!probe) die(`unknown provider "${as}" — one of: ${Object.keys(probes).join(', ')}`)
  const r = spawnSync(probe[0], probe.slice(1), { env, encoding: 'utf8' })
  const code = (r.stdout || '').trim()
  const ok = code === '200'
  console.log(`${name} (${label(project, config)}) as ${as}: ${ok ? 'VALID' : 'INVALID/REJECTED'}  [http ${code || 'n/a'}]`)
  process.exit(ok ? 0 : 1)
} else if (cmd === 'export') {
  // ------------------------------------------------------------------------- export
  // Publishes a secret to a vendor by writing a REFERENCE key into Doppler `<sync project>/<vendor>`:
  //   <PROJECT>__<NAME> = ${<project>.<config>.<NAME>}
  // Something in the repo (a sync Worker, a Doppler integration) mirrors that config into the vendor.
  // No value is read: the source is checked by name, and the only thing written is the reference string.
  // Configured by fleet.config.json `doppler.export`: { "project": "sync", "vendors": ["cloudflare"] }.
  const exp = SETTINGS?.doppler?.export
  const SYNC_PROJECT = typeof exp?.project === 'string' && exp.project ? exp.project : null
  const VENDORS = Array.isArray(exp?.vendors) ? exp.vendors.filter((v) => typeof v === 'string' && /^[a-z0-9][a-z0-9_-]*$/.test(v)) : []
  if (!SYNC_PROJECT || VENDORS.length === 0) die('secret export: not configured here (fleet.config.json doppler.export: { "project": "<sync project>", "vendors": ["<config>"] }).')
  const usage = [
    `usage: secret export <project>/<config> <NAME> --to ${VENDORS.join('|')}`,
    `       secret export <project>/<config> <NAME> --to ${VENDORS[0]} --remove`,
    `       secret export --list [--to ${VENDORS[0]}]`,
  ].join('\n')
  const list = takeBool('list')
  const remove = takeBool('remove')
  const to = flag('to', list ? VENDORS[0] : '')
  if (!VENDORS.includes(to)) die(`${usage}\n--to must be one of: ${VENDORS.join(', ')}`)
  const SYNC_KEY = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*__[A-Z][A-Z0-9_]*$/

  if (list) {
    const keys = namesIn(SYNC_PROJECT, to).filter((n) => SYNC_KEY.test(n))
    for (const key of keys) console.log(key)
    console.log(`(${keys.length} exported to ${to} via ${SYNC_PROJECT}/${to})`)
    process.exit(0)
  }

  const positional = argv.filter((a) => !a.startsWith('--'))
  if (positional.length !== 2 || argv.length !== 2) die(usage)
  const [source, name] = positional
  const m = /^([a-z0-9][a-z0-9_-]*)\/([a-z0-9][a-z0-9_-]*)$/.exec(source)
  if (!m) die(`${usage}\nsource must be <project>/<config>, e.g. web/prd`)
  const [, project, config] = m
  if (project === SYNC_PROJECT) die(`source cannot be the ${SYNC_PROJECT} project itself`)
  refuseLocalProd(project, config)
  if (!/^[A-Z][A-Z0-9_]*$/.test(name) || name.startsWith('DOPPLER_') || name.includes('__')) {
    die(`invalid secret name "${name}"`)
  }
  const key = `${project.toUpperCase().replace(/-/g, '_')}__${name}`
  if (!SYNC_KEY.test(key)) die(`cannot form a sync key from ${project}/${name}`)

  if (remove) {
    if (!namesIn(SYNC_PROJECT, to).includes(key)) die(`${key} is not exported to ${to}`)
    // stdout (Doppler prints the remaining secrets) is captured and discarded, never printed.
    runDoppler(['secrets', 'delete', key, '--project', SYNC_PROJECT, '--config', to, '--yes'])
    console.log(`removed ${key} from ${SYNC_PROJECT}/${to}; the sync deletes it from ${to}`)
    process.exit(0)
  }

  if (!namesIn(project, config).includes(name)) die(`${name}: MISSING in ${project}/${config}; nothing exported`)
  const reference = `\${${project}.${config}.${name}}`
  // The reference goes in on stdin; Doppler's output (which shows resolved values) is discarded.
  const r = spawnSync('doppler', ['secrets', 'set', key, '--project', SYNC_PROJECT, '--config', to], {
    input: reference,
    encoding: 'utf8',
    stdio: ['pipe', 'ignore', 'pipe'],
  })
  if (r.status !== 0) die(`doppler secrets set failed: ${firstError(r.stderr)}`)
  if (!namesIn(SYNC_PROJECT, to).includes(key)) die(`${key} did not appear in ${SYNC_PROJECT}/${to}`)
  console.log(`exported ${project}/${config} ${name} → ${SYNC_PROJECT}/${to} ${key} (reference); the sync copies it to ${to}`)
  process.exit(0)
} else if (cmd === 'whoami') {
  const r = runDoppler(['me'], { quiet: true })
  const filtered = spawnSync('node', [REDACTOR], { input: r.stdout + (r.stderr || ''), encoding: 'utf8' })
  process.stdout.write(filtered.stdout)
  process.exit(0)
} else if (cmd !== 'run') {
  console.log(
    [
      'secret — work with Doppler secrets without ever printing one.',
      '',
      '  secret ls [--project P] [--config C]        list secret NAMES',
      '  secret check NAME [NAME...] [--last4]       SET/EMPTY/MISSING/UNKNOWN + length + fingerprint',
      '  secret fingerprint NAME [NAME...]           sha256 prefix only',
      '  secret diff [--project P] --config A --config B',
      '  secret run [--project P] [--config C] -- <command>',
      '  secret verify NAME --as cloudflare|slack|pulumi|github|aws|r2',
      '                                              r2: --key-id ID_NAME --bucket B --account-id A (lists one object)',
      '  secret whoami',
      '  secret export <project>/<config> NAME --to <vendor> [--remove]   (fleet.config.json doppler.export)',
      '  secret export --list [--to <vendor>]',
      '  secret set NAME [--project P] [--config C] --from-clipboard [--keep-clipboard]',
      '                                              clipboard → Doppler; prints SET + len + fingerprint,',
      '                                              checks the stored fingerprint, clears the clipboard',
      '  secret create NAME [--project P] [--config C] (--generate kek|token | --from-clipboard)',
      '                                              never overwrites: writes only when the read worked and NAME is absent',
      '  secret login [--paste | --status]           (human) this folder\'s read-only dev service token',
      '',
      'Defaults: --project $DOPPLER_PROJECT, else fleet.config.json doppler.project, else the folder\'s Doppler setup;',
      '--config $DOPPLER_CONFIG, else doppler.devConfig ("dev").',
      'Locally, prod and platform configs are refused unless a human runs this at a terminal.',
    ].join('\n'),
  )
  process.exit(cmd ? 1 : 0)
}
