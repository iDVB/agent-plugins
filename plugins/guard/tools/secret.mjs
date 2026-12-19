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
 *   secret delete NAME                       remove one secret, checks it is gone
 *   secret import FILE|-                     a .env file → a dev config; NAME + len + fingerprint per line
 *   secret create-project NAME [--configs dev,prd]   a new Doppler project (temporary login)
 *   secret batch PLAN|-                      set/delete/copy/move/touch, listed; ONE temporary login for all (#479)
 *   secret touch NAME --project P --config C NAME shows as "updated" in the webhook diff; value unchanged
 *   secret clipboard                         what kind of value the clipboard holds; no login
 *   secret login [--paste | --status]        this folder's Doppler service tokens (login.mjs)
 *
 * Writes (set, create, delete; import, which refuses prod) use, in order: on a prod/platform config locally, a temporary user login the
 * person approves in the browser (lib/doppler-session.mjs, revoked before exit; nothing persists); on a dev
 * config, this checkout's read/write token from `secret login` (its write scope); else the folder's own
 * token.
 *
 * Defaults come from the repo's fleet.config.json `doppler` block: `project` (else $DOPPLER_PROJECT, else
 * the folder's own Doppler setup), `devConfig` (default `dev`) and `workplace` (for the temporary login).
 * A repo with a Doppler project per service lists `projects` instead: the default is the pair whose `path` holds
 * the current folder, and a read of a listed pair uses that pair's read-only token from `secret login`.
 *
 * The one rule this file must never break: a secret value may live in memory, may be handed to a child
 * process, and may be hashed, but it is never written to stdout, stderr, a file, an argv, or an env var of
 * anything that prints.
 */
import { createHash, randomBytes } from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { dopplerShape, scopesWithTokens, tempLogin, tokenScopedExactlyTo, writeScope } from './lib/doppler-session.mjs'
import { agentEnvVar, dopplerSettings, firstError, forbiddenConfig, isCI, isInteractiveHuman, repoSettings, settingsRoot } from './lib/env.mjs'
import { defaultPair, readArgs } from './lib/login-plan.mjs'
import { lineRedactor, valueVariants } from '../secret-guard/lib/stream.mjs'
import { STRUCTURAL } from '../secret-guard/lib/patterns.mjs'
import { notify } from './lib/notify.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const REDACTOR = join(HERE, '..', 'secret-guard', 'redact.mjs')

/** Every value `doppler run` will inject for this target (Doppler's own DOPPLER_* names excluded), or null. */
function injectedValues(project, config, session) {
  const r = spawnSync('doppler', ['secrets', 'download', '--no-file', '--format', 'json', ...where(project, config), ...session.args], {
    encoding: 'utf8',
    env: session.env,
    stdio: ['ignore', 'pipe', 'ignore'],
    maxBuffer: 16 * 1024 * 1024,
  })
  if (r.status !== 0) return null
  try {
    return Object.entries(JSON.parse(r.stdout))
      .filter(([k, v]) => !k.startsWith('DOPPLER_') && typeof v === 'string')
      .map(([, v]) => v)
  } catch {
    return null
  }
}
const SETTINGS = repoSettings()
const DOPPLER = dopplerSettings(SETTINGS)
const FORBIDDEN = forbiddenConfig(SETTINGS)
const ROOT = settingsRoot(SETTINGS)
/** The default project/config: doppler.project, else the doppler.projects pair for this folder (login-plan.mjs). */
const PAIR = defaultPair(DOPPLER, ROOT)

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
/** Which Doppler credential a call uses: extra args (`--scope …`) and env (a temp DOPPLER_CONFIG_DIR). */
const AMBIENT = { args: [], env: process.env, hint: '' }
/** Scopes holding a token, read once, only in a repo that may have per-service read tokens. */
let SCOPED
/** The credential for a read of project/config: its own read token when `secret login` installed one, else the folder's. */
function readSession(project, config) {
  if (DOPPLER.project && DOPPLER.projects.length === 0) return AMBIENT
  SCOPED ??= scopesWithTokens()
  const args = readArgs(project, config, DOPPLER, ROOT, SCOPED)
  return args.length ? { ...AMBIENT, args } : AMBIENT
}
function getValue(name, project, config, session = readSession(project, config), { raw = false } = {}) {
  // --raw: the stored text (a ${proj.cfg.X} reference stays a reference), for copy/move/touch, which write it back.
  const r = spawnSync('doppler', ['secrets', 'get', name, '--plain', ...(raw ? ['--raw'] : []), ...where(project, config), ...session.args], { encoding: 'utf8', env: session.env })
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
  if (!project) return null
  if (project === DOPPLER.project) return DOPPLER.devConfig
  if (PAIR && project === PAIR.project) return PAIR.config
  return DOPPLER.projects.find((p) => p.project === project)?.config ?? DOPPLER.devConfig
}

/**
 * `{ project, config }` from the flags. Reads of a prod/platform config are refused locally (refuseLocalProd);
 * a write (`{ write: true }`) to one is allowed and marked `prod`, because it goes through a temporary login
 * the person approves in the browser (writeSession).
 */
function target({ write = false } = {}) {
  const project = flag('project', process.env.DOPPLER_PROJECT || DOPPLER.project || PAIR?.project) || null
  const config = flag('config', defaultConfig(project)) || null
  const prod = Boolean(config && FORBIDDEN.test(config)) && !isCI()
  if (write && prod) {
    if (!project) die(`secret: a write to ${config} needs --project (the temporary login has no folder setup to fall back on).`)
    return { project, config, prod }
  }
  refuseLocalProd(project, config)
  return { project, config, prod: false }
}

/**
 * The credential for a write to project/config:
 *   prod (locally): a temporary user login, approved in the browser, revoked on exit. `approve` names the write.
 *   dev: this checkout's read/write token at its write scope, when `secret login` installed one;
 *   else the folder's own token (read-only after `secret login`, so the write fails with a hint).
 */
function writeSession(project, config, prod, approve) {
  if (prod) {
    try {
      const s = tempLogin({ workplace: process.env.DOPPLER_WORKPLACE?.trim() || DOPPLER.workplace, approve })
      return { ...s, hint: '' }
    } catch (error) {
      die(`secret: ${error instanceof Error ? error.message : String(error)} Nothing was written.`)
    }
  }
  const scope = writeScope(project, config)
  if (scope && tokenScopedExactlyTo(scope)) return { args: ['--scope', scope], env: process.env, hint: '' }
  return {
    ...AMBIENT,
    hint: `This checkout has no read/write token for ${label(project, config)}: the person runs \`secret login\` once in their own terminal to install one.`,
  }
}

function runDoppler(args, { quiet = false } = {}) {
  const r = spawnSync('doppler', args, { encoding: 'utf8' })
  if (r.status !== 0 && !quiet) die(`doppler ${args[0]} failed: ${firstError(r.stderr)}`)
  return r
}

/** Secret names from `doppler secrets --only-names` (table or JSON). */
function namesIn(project, config) {
  return runDoppler(['secrets', '--only-names', ...where(project, config), ...readSession(project, config).args])
    .stdout.split('\n')
    .map((l) => l.replace(/[│|]/g, ' ').trim())
    .filter((l) => /^[A-Z][A-Z0-9_]*$/.test(l))
}

// ------------------------------------------------------------------------ set, create
// Token handoff: the agent fills a dashboard's token form and stops before Create; the human clicks
// Create and copies the token; then this reads the clipboard in-process and hands it to `doppler
// secrets set` on stdin. The value is never printed, never an argv element, and never seen by the agent
// that ran the command.
//
// `create` is `set` that never overwrites: it writes only when Doppler read the config and the name isn't
// there. It can also generate the value itself (--generate kek|token), so a new key never passes through
// the clipboard, a pipe or the screen.

/**
 * The clipboard as a value (trailing newline dropped), plus notes on its shape. Dies when empty, and when it
 * holds a Doppler login code or user token (a login once put its code there and it got stored as the secret);
 * a Doppler service token only with `--doppler-token`. Always read BEFORE any temporary login starts.
 */
function readClipboard(verb, { allowDopplerToken = false } = {}) {
  const clip = spawnSync('pbpaste', [], { stdio: ['ignore', 'pipe', 'ignore'] })
  if (clip.error || clip.status !== 0) die(`secret ${verb}: could not read the clipboard (pbpaste failed; macOS only). Nothing was written.`)
  const value = clip.stdout.toString('utf8').replace(/\r?\n$/, '')
  if (value.trim() === '') die(`secret ${verb}: the clipboard is empty. Copy the value, then run this again. Nothing was written.`)
  const shape = dopplerShape(value)
  if (shape && !(shape.kind === 'token' && allowDopplerToken)) {
    const way = shape.kind === 'token' ? ' If you really mean to store a Doppler service token, add --doppler-token.' : ''
    die(`secret ${verb}: the clipboard holds ${shape.why}, not the secret you meant to copy. Copy the secret again, then rerun.${way} Nothing was written.`)
  }
  const notes = []
  if (/[\r\n]/.test(value)) notes.push('multi-line')
  else if (/\s/.test(value)) notes.push('contains spaces: check you copied only the token')
  return { value, notes }
}

/** Writes value to Doppler on stdin, reads it back, compares fingerprints, prints SET + len + fingerprint. */
function storeValue(verb, name, project, config, value, { source, from = 'clipboard', notes = [], retryNote = '', session = AMBIENT, raw = false }) {
  const w = spawnSync('doppler', ['secrets', 'set', name, ...where(project, config), '--silent', ...session.args], {
    input: value,
    env: session.env,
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
    if (session.hint) console.error(session.hint)
    die(retryNote || 'Nothing was confirmed written.')
  }
  const want = describe(value)
  const got = getValue(name, project, config, session, { raw })
  const back = got.ok ? describe(got.value) : null
  if (!back || back.state !== 'SET') die(`secret ${verb}: ${name} did not read back as SET in ${label(project, config)}. ${retryNote}`.trimEnd())
  if (back.fingerprint !== want.fingerprint) {
    const whose = { clipboard: "clipboard's", file: "file's", source: "source's" }[from] ?? "generated value's"
    die(`secret ${verb}: ${name} read back as ${back.fingerprint}, not the ${whose} ${want.fingerprint}. ${retryNote}`.trimEnd())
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

/** A keyring entry's key id, as the keyring parser accepts it. */
const KID = /^[a-z0-9-]{1,16}$/

/** Generated values: kek = a keyring entry (<kid>:<base64url of 32 bytes>, kid k1 unless --kid); token = 32 random bytes, base64url. */
const GENERATORS = {
  kek: (kid = 'k1') => `${kid}:${randomBytes(32).toString('base64url')}`,
  token: () => randomBytes(32).toString('base64url'),
}

if (cmd === 'set') {
  const USAGE = 'usage: secret set NAME [--project P] [--config C] --from-clipboard [--keep-clipboard] [--doppler-token]'
  const fromClipboard = takeBool('from-clipboard')
  const keepClipboard = takeBool('keep-clipboard')
  const allowDopplerToken = takeBool('doppler-token')
  if (argv.some((a) => /^--(?:project|config)$/.test(a) && (argv[argv.indexOf(a) + 1] ?? '-').startsWith('-'))) die(USAGE)
  const { project, config, prod } = target({ write: true })
  const names = argv.filter((a) => !a.startsWith('-'))
  if (names.length !== 1 || argv.some((a) => a.startsWith('-'))) die(USAGE)
  if (!fromClipboard) die(`${USAGE}\n--from-clipboard is the only value source: a value never goes on the command line.`)
  const name = secretName('set', names[0])
  // The clipboard first, the login after: nothing a login does can end up as the value.
  const { value, notes } = readClipboard('set', { allowDopplerToken })
  const session = writeSession(project, config, prod, `set ${name} in ${label(project, config)}`)
  const retryNote = 'The clipboard was left as is so you can retry; clear it with: pbcopy < /dev/null'
  try {
    storeValue('set', name, project, config, value, { source: 'from the clipboard', notes, retryNote, session })
  } finally {
    session.close?.()
  }
  clearClipboard(keepClipboard)
  process.exit(0)
}

// ------------------------------------------------------------------------ import
// A .env-style file (or stdin) → a dev config, one `doppler secrets set` per name with the value on stdin, each
// read back and fingerprint-checked. Values are never printed: only NAME, length and fingerprint. Existing names
// are skipped unless --overwrite. Prod and platform configs are refused: a bulk write there is `secret set` one
// name at a time, through the temporary login.

/**
 * `NAME=value` lines: `export ` prefix, `#` comments, blank lines; 'single' (literal), "double" (\n \t \" \\
 * escapes, may span lines) or bare values (trailing ` # comment` dropped). No `$VAR` expansion.
 * @returns {{ entries: { name: string, value: string, line: number }[], errors: string[] }}
 */
function parseDotenv(text) {
  const entries = []
  const errors = []
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (/^\s*(?:#.*)?$/.test(line)) continue
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s?(.*)$/.exec(line)
    if (!m) {
      errors.push(`line ${i + 1}: not NAME=value`)
      continue
    }
    const [, name, raw] = m
    const start = i + 1
    let value
    if (raw.startsWith("'")) {
      const end = raw.indexOf("'", 1)
      if (end === -1) {
        errors.push(`line ${start}: ${name} has no closing '`)
        continue
      }
      value = raw.slice(1, end)
    } else if (raw.startsWith('"')) {
      let body = raw.slice(1)
      let close = -1
      for (let j = 0; ; j++) {
        if (j >= body.length) {
          if (i + 1 >= lines.length) break
          body += `\n${lines[++i]}`
        }
        if (body[j] === '\\') j++
        else if (body[j] === '"') {
          close = j
          break
        }
      }
      if (close === -1) {
        errors.push(`line ${start}: ${name} has no closing "`)
        continue
      }
      value = body
        .slice(0, close)
        .replace(
          /\\([nrt"\\])/g,
          (_, c) => ({ n: '\n', r: '\r', t: '\t', '"': '"', '\\': '\\' })[c],
        )
    } else {
      value = raw.replace(/\s+#.*$/, '').trim()
    }
    entries.push({ name, value, line: start })
  }
  return { entries, errors }
}

if (cmd === 'import') {
  const USAGE =
    'usage: secret import (FILE | -) [--project P] [--config C] [--overwrite] [--dry-run] [--doppler-token]'
  const overwrite = takeBool('overwrite')
  const dryRun = takeBool('dry-run')
  const allowDopplerToken = takeBool('doppler-token')
  if (
    argv.some(
      (a) => /^--(?:project|config)$/.test(a) && (argv[argv.indexOf(a) + 1] ?? '-').startsWith('-'),
    )
  )
    die(USAGE)
  const { project, config, prod } = target({ write: true })
  if (prod || (config && FORBIDDEN.test(config))) {
    die(
      `secret import: refusing ${label(project, config)}: import writes dev configs only. For prod, \`secret set NAME --project ${project ?? 'P'} --config ${config} --from-clipboard\` one name at a time. Nothing was written.`,
    )
  }
  const sources = argv.filter((a) => a === '-' || !a.startsWith('-'))
  if (sources.length !== 1 || argv.some((a) => a !== '-' && a.startsWith('-'))) die(USAGE)
  const source = sources[0]
  let text
  try {
    if (source === '-') {
      if (process.stdin.isTTY)
        die(
          `secret import: stdin is a terminal; pipe the file in (secret import - < FILE) or name it. Nothing was written.`,
        )
      text = readFileSync(0, 'utf8')
    } else {
      text = readFileSync(source, 'utf8')
    }
  } catch (error) {
    die(
      `secret import: could not read ${source === '-' ? 'stdin' : source} (${error?.code ?? 'error'}). Nothing was written.`,
    )
  }
  const { entries, errors } = parseDotenv(text)
  // Line numbers and names only: never the text of a bad line, which may hold a value.
  if (errors.length)
    die(
      `secret import: ${source === '-' ? 'stdin' : source} is not a .env file:\n  ${errors.join('\n  ')}\nNothing was written.`,
    )
  if (entries.length === 0)
    die(
      `secret import: no NAME=value lines in ${source === '-' ? 'stdin' : source}. Nothing was written.`,
    )
  const seen = new Map()
  for (const e of entries) {
    secretName('import', e.name)
    if (seen.has(e.name))
      die(
        `secret import: ${e.name} is on lines ${seen.get(e.name)} and ${e.line}; keep one. Nothing was written.`,
      )
    seen.set(e.name, e.line)
    const shape = dopplerShape(e.value)
    if (shape && !(shape.kind === 'token' && allowDopplerToken)) {
      die(
        `secret import: ${e.name} (line ${e.line}) holds ${shape.why}.${shape.kind === 'token' ? ' Add --doppler-token if you really mean to store a Doppler service token.' : ''} Nothing was written.`,
      )
    }
  }

  const session = dryRun
    ? AMBIENT
    : writeSession(
        project,
        config,
        false,
        `import ${entries.length} secrets into ${label(project, config)}`,
      )
  try {
    let existing = new Set()
    if (!overwrite) {
      const r = spawnSync(
        'doppler',
        ['secrets', '--only-names', ...where(project, config), ...session.args],
        { encoding: 'utf8', env: session.env },
      )
      if (r.error || r.status !== 0) {
        die(
          `secret import: could not list ${label(project, config)} (${r.error ? 'doppler did not run' : firstError(r.stderr)}), so it can't tell which names exist. Nothing was written. (--overwrite skips this check.)${session.hint ? `\n${session.hint}` : ''}`,
          2,
        )
      }
      existing = new Set(
        r.stdout
          .split('\n')
          .map((l) => l.replace(/[│|]/g, ' ').trim())
          .filter((l) => /^[A-Z_][A-Z0-9_]*$/.test(l)),
      )
    }
    const counts = { set: 0, exists: 0, empty: 0 }
    for (const e of entries) {
      const d = describe(e.value)
      if (d.state === 'EMPTY') {
        console.log(
          `${e.name}: EMPTY  (line ${e.line}; skipped, Doppler keeps no empty value from here)`,
        )
        counts.empty += 1
      } else if (existing.has(e.name)) {
        console.log(
          `${e.name}: EXISTS  (${label(project, config)}; skipped, --overwrite to replace)`,
        )
        counts.exists += 1
      } else if (dryRun) {
        console.log(`${e.name}: would set  len=${d.length}  ${d.fingerprint}`)
        counts.set += 1
      } else {
        const done = Object.values(counts).reduce((n, c) => n + c, 0)
        const retryNote = done
          ? `The names above it were written; rerun to continue (existing names are skipped).`
          : 'Nothing was written.'
        storeValue('import', e.name, project, config, e.value, {
          source: `from ${source === '-' ? 'stdin' : source}`,
          from: 'file',
          retryNote,
          session,
        })
        counts.set += 1
      }
    }
    const verb = dryRun ? 'would set' : 'set'
    console.log(
      `${verb} ${counts.set}, skipped ${counts.exists} existing and ${counts.empty} empty  (${label(project, config)})${dryRun ? '  [dry run: nothing written]' : ''}`,
    )
  } finally {
    session.close?.()
  }
  process.exit(0)
}

// ------------------------------------------------------------------------ clipboard, batch, touch (#479)
// `secret clipboard`: what kind of value the clipboard holds (never the value), with no login and no Doppler call.
if (cmd === 'clipboard' || cmd === 'clipboard-check') {
  if (argv.length) die('usage: secret clipboard')
  const clip = spawnSync('pbpaste', [], { stdio: ['ignore', 'pipe', 'ignore'] })
  if (clip.error || clip.status !== 0) die('secret clipboard: could not read the clipboard (pbpaste failed; macOS only).')
  const value = clip.stdout.toString('utf8').replace(/\r?\n$/, '')
  if (value.trim() === '') {
    console.log('clipboard: EMPTY')
    process.exit(0)
  }
  console.log(`clipboard: ${clipboardKind(value)}  len=${value.length}  ${describe(value).fingerprint}${clipboardNotes(value)}`)
  process.exit(0)
}

/** What a value looks like: a Doppler login code or token, a known credential shape, else plain text. Never the value. */
function clipboardKind(value) {
  const shape = dopplerShape(value)
  if (shape) return `${shape.why}: ${shape.kind === 'token' ? 'refused by set unless --doppler-token' : 'refused by set'}`
  const known = STRUCTURAL.find((r) => new RegExp(`^\\s*(?:${r.re.source})\\s*$`, r.re.flags.replace('g', '')).test(value))
  if (known) return `looks like ${known.cls}`
  if (/^\$\{[\w.-]+\}$/.test(value.trim())) return 'a Doppler reference'
  if (/^https?:\/\/\S+$/.test(value.trim())) return 'a URL'
  return 'text (no known credential shape)'
}

function clipboardNotes(value) {
  const n = []
  if (/[\r\n]/.test(value)) n.push(`${value.split(/\r?\n/).length} lines`)
  else if (/\s/.test(value)) n.push('contains spaces')
  if (value !== value.trim()) n.push('leading/trailing whitespace')
  return n.length ? `  (${n.join(', ')})` : ''
}

/** Sleep without a timer loop: the batch is synchronous end to end. */
function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/**
 * The plan grammar, one op per line (blank lines and # comments ignored):
 *   set NAME P/C            value from the clipboard (copied when asked)
 *   delete NAME P/C
 *   copy NAME P/C P/C       source → target, raw (a ${…} reference stays a reference)
 *   move NAME P/C P/C       copy, then delete from the source
 *   touch NAME P/C          make NAME show up as "updated" in Doppler's webhook diff (throwaway value, then back)
 */
const OPS = { set: 1, delete: 1, copy: 2, move: 2, touch: 1 }
const PAIR_RE = /^([a-z0-9][\w-]*)\/([a-z0-9][\w-]*)$/i
const MAX_OPS = 50

function parsePlan(text) {
  const ops = []
  text.split(/\r?\n/).forEach((raw, i) => {
    const line = raw.replace(/#.*$/, '').trim()
    if (!line) return
    const [op, name, ...pairs] = line.split(/\s+/)
    const where_ = `plan line ${i + 1}`
    if (!(op in OPS)) die(`secret batch: ${where_}: "${op}" is not one of ${Object.keys(OPS).join(', ')}. Nothing was written.`)
    if (pairs.length !== OPS[op]) die(`secret batch: ${where_}: ${op} takes NAME and ${OPS[op] === 2 ? 'two project/config pairs (from, to)' : 'one project/config pair'}. Nothing was written.`)
    if (!name || name.includes('=')) die(`secret batch: ${where_}: a plan holds names, never values. Nothing was written.`)
    secretName('batch', name)
    const parsed = pairs.map((p) => {
      const m = PAIR_RE.exec(p)
      if (!m) die(`secret batch: ${where_}: "${p}" is not project/config (e.g. web/prd). Nothing was written.`)
      return { project: m[1], config: m[2] }
    })
    if (parsed.length === 2 && parsed[0].project === parsed[1].project && parsed[0].config === parsed[1].config) die(`secret batch: ${where_}: from and to are the same config. Nothing was written.`)
    ops.push({ op, name, pairs: parsed })
  })
  if (!ops.length) die('secret batch: the plan is empty. Nothing was written.')
  if (ops.length > MAX_OPS) die(`secret batch: ${ops.length} ops; at most ${MAX_OPS} per approval. Split the plan. Nothing was written.`)
  return ops
}

const isProd = ({ config }) => FORBIDDEN.test(config) && !isCI()
const opLabel = ({ op, name, pairs }) =>
  pairs.length === 2 ? `${op} ${name}  ${label(pairs[0].project, pairs[0].config)} → ${label(pairs[1].project, pairs[1].config)}` : `${op} ${name}  in ${label(pairs[0].project, pairs[0].config)}`

/**
 * Runs a plan under at most ONE temporary login: every prod/platform pair shares it, dev pairs use their write
 * token. Order: print the plan, log in (the person approves the listed plan once), check every read the plan
 * needs, then run the ops in order, printing each result; the login is revoked at the end, on error and on signals.
 */
function runPlan(verb, ops, { keepClipboard = false, allowDopplerToken = false, waitSeconds = 300, dryRun = false } = {}) {
  const prodOps = ops.filter((o) => o.pairs.some(isProd)).length
  console.log(`secret ${verb}: ${ops.length} op${ops.length === 1 ? '' : 's'}${prodOps ? `, ${prodOps} on prod/platform configs` : ''}:`)
  const mark = (o) => (o.pairs.length === 2 && isProd(o.pairs[0]) && !isProd(o.pairs[1]) ? '  [prod → non-prod: agents can read it there]' : o.pairs.some(isProd) ? '  [prod]' : '')
  ops.forEach((o, i) => console.log(`  ${i + 1}. ${opLabel(o)}${mark(o)}`))
  if (dryRun) {
    console.log('[dry run: no login, nothing written]')
    process.exit(0)
  }
  let login = null
  if (prodOps) {
    try {
      login = tempLogin({ workplace: process.env.DOPPLER_WORKPLACE?.trim() || DOPPLER.workplace, approve: `run these ${ops.length} op${ops.length === 1 ? '' : 's'} (${ops.map((o) => `${o.op} ${o.name}`).join(', ')})` })
    } catch (error) {
      die(`secret ${verb}: ${error instanceof Error ? error.message : String(error)} Nothing was written.`)
    }
  }
  const sessions = new Map()
  const sessionFor = (pair) => {
    if (isProd(pair)) return { ...login, hint: '' }
    const key = `${pair.project}/${pair.config}`
    if (!sessions.has(key)) sessions.set(key, writeSession(pair.project, pair.config, false, ''))
    return sessions.get(key)
  }
  try {
    // Preflight: every name the plan reads must read, before anything is written.
    for (const o of ops) {
      if (o.op === 'set') continue
      const src = o.pairs[0]
      const got = getValue(o.name, src.project, src.config, sessionFor(src), { raw: true })
      if (!got.ok) die(`secret ${verb}: preflight: ${readFailure(o.name, src.project, src.config, got)}. Nothing was written.`)
    }
    ops.forEach((o, i) => {
      const step = `${i + 1}/${ops.length}`
      const rest = i + 1 < ops.length ? ` Steps ${i + 2}-${ops.length} did not run.` : ''
      const [a, b] = o.pairs
      if (o.op === 'set') {
        const { value, notes } = awaitClipboard(o, step, { allowDopplerToken, waitSeconds, rest })
        storeValue(verb, o.name, a.project, a.config, value, { source: 'from the clipboard', notes, retryNote: `Nothing more was written.${rest}`, session: sessionFor(a) })
      } else if (o.op === 'delete') {
        deleteName(verb, o.name, a, sessionFor(a), rest)
      } else if (o.op === 'copy' || o.op === 'move') {
        const got = getValue(o.name, a.project, a.config, sessionFor(a), { raw: true })
        if (!got.ok) die(`secret ${verb}: ${readFailure(o.name, a.project, a.config, got)}.${rest}`)
        storeValue(verb, o.name, b.project, b.config, got.value, { source: `copied raw from ${label(a.project, a.config)}`, from: 'source', retryNote: `Nothing more was written.${rest}`, session: sessionFor(b), raw: true })
        if (o.op === 'move') deleteName(verb, o.name, a, sessionFor(a), rest)
      } else if (o.op === 'touch') {
        touchName(verb, o.name, a, sessionFor(a), rest)
      }
    })
    // Each set cleared the clipboard before asking; clear the last value too.
    if (ops.some((o) => o.op === 'set')) clearClipboard(keepClipboard)
    console.log(`secret ${verb}: all ${ops.length} done.${login ? ' Temporary login revoked.' : ''}`)
  } finally {
    login?.close()
  }
}

/** Clears the clipboard, asks the person to copy NAME's value, and waits for it (so a stale value is never stored). */
function awaitClipboard(o, step, { allowDopplerToken, waitSeconds, rest }) {
  const where_ = label(o.pairs[0].project, o.pairs[0].config)
  spawnSync('pbcopy', [], { input: '', stdio: ['pipe', 'ignore', 'ignore'] })
  console.error(`>>> [${step}] Copy the value for ${o.name} (${where_}) now. Waiting up to ${waitSeconds}s.`)
  notify(`Copy the value for ${o.name}`, `secret batch step ${step}: ${where_}`)
  const deadline = Date.now() + waitSeconds * 1000
  let warned = ''
  while (Date.now() < deadline) {
    const clip = spawnSync('pbpaste', [], { stdio: ['ignore', 'pipe', 'ignore'] })
    if (clip.error || clip.status !== 0) die(`secret batch: could not read the clipboard (pbpaste failed; macOS only).${rest}`)
    const value = clip.stdout.toString('utf8').replace(/\r?\n$/, '')
    if (value.trim() !== '') {
      const shape = dopplerShape(value)
      if (!shape || (shape.kind === 'token' && allowDopplerToken)) {
        const notes = []
        if (/[\r\n]/.test(value)) notes.push('multi-line')
        else if (/\s/.test(value)) notes.push('contains spaces: check you copied only the token')
        return { value, notes }
      }
      if (warned !== shape.why) console.error(`>>> the clipboard holds ${shape.why}, not ${o.name}'s value; copy the value.`)
      warned = shape.why
    }
    sleep(500)
  }
  die(`secret batch: no value for ${o.name} was copied within ${waitSeconds}s.${rest} The steps above it ran.`)
}

function deleteName(verb, name, { project, config }, session, rest) {
  // stdout (Doppler prints the remaining secrets) is discarded, never printed.
  const r = spawnSync('doppler', ['secrets', 'delete', name, ...where(project, config), '--yes', ...session.args], { encoding: 'utf8', env: session.env, stdio: ['ignore', 'ignore', 'pipe'] })
  if (r.status !== 0) die(`secret ${verb}: doppler secrets delete failed for ${name} in ${label(project, config)}: ${firstError(r.stderr)}${session.hint ? `\n${session.hint}` : ''}${rest}`)
  const after = getValue(name, project, config, session)
  if (!after.missing) die(`secret ${verb}: ${name} still reads in ${label(project, config)} (${after.ok ? 'present' : after.error}).${rest}`)
  console.log(`${name}: DELETED  (${label(project, config)})`)
}

/**
 * Makes NAME appear as "updated" in the config's webhook diff without changing its value for good: writes a
 * throwaway value, then the raw original back at once (two "updated" events; a reference stays a reference).
 * Never delete + set: a "removed" event deletes the secret downstream. A sync that runs between the two writes
 * can briefly store the throwaway value; it ends on the original, but check the downstream fingerprint after.
 */
function touchName(verb, name, { project, config }, session, rest) {
  const got = getValue(name, project, config, session, { raw: true })
  if (!got.ok) die(`secret ${verb}: ${readFailure(name, project, config, got)}.${rest}`)
  const original = got.value
  const throwaway = `secret-touch-${randomBytes(9).toString('base64url')}`
  const w = spawnSync('doppler', ['secrets', 'set', name, ...where(project, config), '--silent', ...session.args], { input: throwaway, env: session.env, stdio: ['pipe', 'ignore', 'pipe'] })
  if (w.status !== 0) die(`secret ${verb}: touch ${name}: the first write failed in ${label(project, config)}: ${firstError(String(w.stderr ?? ''))}. The value is unchanged.${rest}`)
  storeValue(verb, name, project, config, original, {
    source: 'touched: throwaway value, then the original back',
    from: 'source',
    retryNote: `URGENT: ${name} may now hold a throwaway value in ${label(project, config)}; restore its value with \`secret set\`.${rest}`,
    session,
    raw: true,
  })
}

if (cmd === 'batch' || cmd === 'touch') {
  const keepClipboard = takeBool('keep-clipboard')
  const allowDopplerToken = takeBool('doppler-token')
  const dryRun = takeBool('dry-run')
  const wait = flag('wait', '300')
  const waitSeconds = Number(wait)
  if (!Number.isInteger(waitSeconds) || waitSeconds < 5 || waitSeconds > 1800) die('secret batch: --wait is whole seconds, 5 to 1800.')
  let ops
  if (cmd === 'touch') {
    const USAGE = 'usage: secret touch NAME [NAME...] --project P --config C [--dry-run]'
    const { project, config } = target({ write: true })
    const names = argv.filter((a) => !a.startsWith('-'))
    if (!names.length || argv.some((a) => a.startsWith('-')) || !project || !config) die(USAGE)
    ops = names.map((n) => ({ op: 'touch', name: secretName('touch', n), pairs: [{ project, config }] }))
  } else {
    const USAGE = 'usage: secret batch (PLAN_FILE | -) [--dry-run] [--wait SECONDS] [--keep-clipboard] [--doppler-token]'
    if (argv.length !== 1 || (argv[0].startsWith('-') && argv[0] !== '-')) die(USAGE)
    let text
    try {
      text = readFileSync(argv[0] === '-' ? 0 : argv[0], 'utf8')
    } catch (error) {
      die(`secret batch: could not read ${argv[0] === '-' ? 'stdin' : argv[0]} (${error?.code ?? 'error'}). Nothing was written.`)
    }
    ops = parsePlan(text)
  }
  runPlan(cmd, ops, { keepClipboard, allowDopplerToken, waitSeconds, dryRun })
  process.exit(0)
}

if (cmd === 'delete' || cmd === 'rm') {
  const USAGE = 'usage: secret delete NAME [--project P] [--config C]'
  if (argv.some((a) => /^--(?:project|config)$/.test(a) && (argv[argv.indexOf(a) + 1] ?? '-').startsWith('-'))) die(USAGE)
  const { project, config, prod } = target({ write: true })
  const names = argv.filter((a) => !a.startsWith('-'))
  if (names.length !== 1 || argv.some((a) => a.startsWith('-'))) die(USAGE)
  const name = secretName('delete', names[0])
  const session = writeSession(project, config, prod, `delete ${name} from ${label(project, config)}`)
  try {
    const before = getValue(name, project, config, session)
    if (!before.ok) die(readFailure(name, project, config, before), before.missing ? 1 : 2)
    // stdout (Doppler prints the remaining secrets) is discarded, never printed.
    const r = spawnSync('doppler', ['secrets', 'delete', name, ...where(project, config), '--yes', ...session.args], {
      encoding: 'utf8',
      env: session.env,
      stdio: ['ignore', 'ignore', 'pipe'],
    })
    if (r.status !== 0) die(`secret delete: doppler secrets delete failed for ${name} in ${label(project, config)}: ${firstError(r.stderr)}${session.hint ? `\n${session.hint}` : ''}`)
    const after = getValue(name, project, config, session)
    if (!after.missing) die(`secret delete: ${name} still reads in ${label(project, config)} (${after.ok ? 'present' : after.error}).`)
    console.log(`${name}: DELETED  (${label(project, config)})`)
  } finally {
    session.close?.()
  }
  process.exit(0)
}

if (cmd === 'create-project') {
  // A new project needs a user login (a service token belongs to one config). Same temporary login as prod
  // writes: approved in the browser, revoked before exit. Configs: Doppler makes dev/stg/prd; --configs adds any
  // missing root config (one environment each), nothing is removed.
  const USAGE = 'usage: secret create-project NAME [--configs dev,prd]'
  const configsArg = flag('configs', '')
  const names = argv.filter((a) => !a.startsWith('-'))
  if (names.length !== 1 || argv.some((a) => a.startsWith('-'))) die(USAGE)
  const project = names[0]
  if (!/^[a-z0-9][a-z0-9_-]{0,59}$/.test(project)) die(`secret create-project: "${project}" is not a project name (a-z, 0-9, _ and -). Nothing was created.`)
  const wanted = configsArg ? configsArg.split(',').map((c) => c.trim()).filter(Boolean) : []
  if (wanted.some((c) => !/^[a-z0-9][a-z0-9_-]{0,59}$/.test(c))) die(`${USAGE}\n--configs takes config names (a-z, 0-9, _ and -), comma-separated.`)
  if (isCI()) die('secret create-project: not from CI; it needs the person to approve a Doppler login in the browser.')
  const session = writeSession(null, null, true, `create the Doppler project ${project}`)
  const dop = (args) => spawnSync('doppler', [...args, ...session.args], { encoding: 'utf8', env: session.env, stdio: ['ignore', 'pipe', 'pipe'] })
  try {
    if (dop(['projects', 'get', project, '--json']).status === 0) die(`secret create-project: ${project} already exists. Nothing was created.`)
    const made = dop(['projects', 'create', project, '--json'])
    if (made.status !== 0) die(`secret create-project: doppler projects create failed: ${firstError(made.stderr)}`)
    const configNames = () => {
      const r = dop(['configs', '--project', project, '--json'])
      try {
        return r.status === 0 ? JSON.parse(r.stdout).map((c) => String(c.name)) : []
      } catch {
        return []
      }
    }
    for (const c of wanted.filter((w) => !configNames().includes(w))) {
      const env = dop(['environments', 'create', c, c, '--project', project])
      if (env.status !== 0) die(`secret create-project: created ${project}, but adding config ${c} failed: ${firstError(env.stderr)}`)
    }
    const have = configNames()
    console.log(`created Doppler project ${project}; configs: ${have.join(', ') || '(could not list)'}`)
    const missing = wanted.filter((w) => !have.includes(w))
    if (missing.length) die(`secret create-project: configs not there after creating: ${missing.join(', ')}`)
    console.log('Next: `secret set NAME --project ' + project + ' --config <c> --from-clipboard`; for agent reads, add it to fleet.config.json doppler.appTokens and rerun `secret login`.')
  } finally {
    session.close?.()
  }
  process.exit(0)
}

if (cmd === 'create') {
  const USAGE = 'usage: secret create NAME [--project P] [--config C] (--generate kek [--kid ID] | --generate token | --from-clipboard [--keep-clipboard] [--doppler-token])'
  const fromClipboard = takeBool('from-clipboard')
  const keepClipboard = takeBool('keep-clipboard')
  const allowDopplerToken = takeBool('doppler-token')
  const gi = argv.indexOf('--generate')
  const generate = gi === -1 ? undefined : (argv.splice(gi, 2)[1] ?? '')
  const ki = argv.indexOf('--kid')
  const kid = ki === -1 ? undefined : (argv.splice(ki, 2)[1] ?? '')
  if (argv.some((a) => /^--(?:project|config)$/.test(a) && (argv[argv.indexOf(a) + 1] ?? '-').startsWith('-'))) die(USAGE)
  const { project, config, prod } = target({ write: true })
  const names = argv.filter((a) => !a.startsWith('-'))
  if (names.length !== 1 || argv.some((a) => a.startsWith('-'))) die(USAGE)
  if (fromClipboard === (generate !== undefined)) die(`${USAGE}\nGive exactly one value source: --generate kek|token, or --from-clipboard.`)
  if (generate !== undefined && !Object.hasOwn(GENERATORS, generate)) die(`secret create: --generate takes kek or token (got "${generate}"). Nothing was written.`)
  if (kid !== undefined && generate !== 'kek') die('secret create: --kid goes with --generate kek only. Nothing was written.')
  // The id is not echoed: a key pasted there by mistake must not reach the output.
  if (kid !== undefined && !KID.test(kid)) die('secret create: --kid takes 1-16 of a-z, 0-9 and "-" (like k2). Nothing was written.')
  const name = secretName('create', names[0])

  // The clipboard first, the login after: nothing a login does can end up as the value.
  const clip = fromClipboard ? readClipboard('create', { allowDopplerToken }) : null
  const session = writeSession(project, config, prod, `create ${name} in ${label(project, config)}`)
  try {
    // Absent only when Doppler read the config and says so. Anything else stops before a value exists.
    const before = getValue(name, project, config, session)
    if (before.ok) {
      const d = describe(before.value)
      const state = d.state === 'SET' ? `SET  len=${d.length}  ${d.fingerprint}` : d.state
      die(`secret create: ${name} already exists in ${label(project, config)} (${state}): not overwriting. Nothing was written.`)
    }
    if (!before.missing) {
      die(`secret create: could not read ${label(project, config)} (${before.error || 'doppler failed'}), so it can't tell whether ${name} exists. Nothing was written.`, 2)
    }

    if (generate !== undefined) {
      storeValue('create', name, project, config, GENERATORS[generate](kid), { source: `generated ${generate}${kid ? ` ${kid}` : ''}`, from: 'generated', session })
    } else {
      const retryNote = 'The clipboard was left as is; clear it with: pbcopy < /dev/null'
      storeValue('create', name, project, config, clip.value, { source: 'from the clipboard', notes: clip.notes, retryNote, session })
      clearClipboard(keepClipboard)
    }
  } finally {
    session.close?.()
  }
  process.exit(0)
}

// ------------------------------------------------------------------------------ ls
if (cmd === 'ls' || cmd === 'list') {
  const { project, config } = target()
  const r = runDoppler(['secrets', '--only-names', ...where(project, config), ...readSession(project, config).args])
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
  const project = flag('project', process.env.DOPPLER_PROJECT || DOPPLER.project || PAIR?.project) || null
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

  // doppler injects; every value it injects is scrubbed by exact match from the child's stdout and stderr (#464), on
  // top of the shape rules, so an error that dumps request headers or the environment cannot carry a value out. The
  // values stay in this process: they are never printed, written to disk or handed to another process.
  const session = readSession(project, config)
  const injected = injectedValues(project, config, session)
  if (!injected) process.stderr.write('[secret-guard] could not list the injected values; output is redacted by shape only.\n')
  const child = spawn('doppler', ['run', ...where(project, config), ...session.args, '--', ...after], {
    stdio: ['inherit', 'pipe', 'pipe'],
  })
  const extraValues = valueVariants(injected ?? [])
  let open = 2
  let exitCode = null
  const done = () => {
    if (open === 0 && exitCode !== null) process.exit(exitCode)
  }
  for (const stream of ['stdout', 'stderr']) {
    const out = process[stream]
    const r = lineRedactor((t) => out.write(t), { extraValues })
    child[stream].setEncoding('utf8')
    child[stream].on('data', (c) => r.push(c))
    child[stream].on('end', () => {
      r.end()
      open--
      done()
    })
  }
  child.on('exit', (code, signal) => {
    exitCode = signal ? 1 : (code ?? 1)
    done()
  })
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
      '  secret create NAME [--project P] [--config C] (--generate kek [--kid ID] | --generate token | --from-clipboard)',
      '                                              never overwrites: writes only when the read worked and NAME is absent;',
      '                                              --kid names the generated key (default k1)',
      '  secret delete NAME [--project P] [--config C]',
      '  secret import (FILE | -) [--project P] [--config C] [--overwrite] [--dry-run]',
      '                                              a .env file → a dev config, one set per name (read back,',
      '                                              fingerprint-checked); existing names skipped; prod refused',
      '  secret create-project NAME [--configs dev,prd]   temporary login; adds missing configs, removes none',
      '  secret login [--paste | --status]           (human) this folder\'s read-only token + dev read/write tokens',
      '  secret batch (PLAN | -) [--dry-run] [--wait S] [--keep-clipboard]',
      '                                              one temporary login for a listed plan; one op per line:',
      '                                                set NAME P/C | delete NAME P/C | touch NAME P/C',
      '                                                copy NAME P/C P/C | move NAME P/C P/C   (raw: references stay)',
      '                                              set clears the clipboard, asks (and notifies) for the value',
      '  secret touch NAME [NAME...] --project P --config C',
      '                                              NAME shows as "updated" in Doppler\'s webhook diff: a throwaway',
      '                                              value, then the raw original back. A sync that runs in between',
      '                                              can briefly store the throwaway; check the downstream fingerprint.',
      '  secret clipboard                            the clipboard\'s kind, length, fingerprint; no login, no value',
      '',
      'Defaults: --project $DOPPLER_PROJECT, else fleet.config.json doppler.project, else the doppler.projects pair',
      'whose path holds this folder, else the folder\'s Doppler setup; --config $DOPPLER_CONFIG, else that pair\'s',
      'config, else doppler.devConfig ("dev"). A listed pair is read with its own token from `secret login`.',
      'Locally, prod and platform configs: reads are refused unless a human runs this at a terminal; set, create and',
      'delete run a temporary Doppler login the person approves in the browser (revoked before exit).',
      'The clipboard is refused when it holds a Doppler login code or token (--doppler-token allows a service token).',
    ].join('\n'),
  )
  process.exit(cmd ? 1 : 0)
}
