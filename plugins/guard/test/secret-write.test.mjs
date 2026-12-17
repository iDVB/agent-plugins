/**
 * #156: `secret set|create|delete|create-project` writes, end to end with fake doppler / pbpaste / pbcopy on PATH.
 *   - dev: the checkout's read/write token at its write scope (`--scope <git dir>/secret-write/<p>/<c>`);
 *   - prod and new projects: a temporary login (private DOPPLER_CONFIG_DIR, --no-copy), revoked on every way out;
 *   - the clipboard is read before any login, and a Doppler login code or token in it is refused.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { dopplerShape } from '../tools/lib/doppler-session.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const SECRET_BIN = join(HERE, '..', 'tools', 'secret.mjs')
// not credential-shaped, so the output redactor can't be what hides it
const VALUE = 'plain-test-value-7c1d9e'
const AUTH_CODE = 'velvet_otter_quietly_jumps'

/**
 * A fake world: a git checkout, repo settings, and fake binaries that log to `events` (one line per call, in order).
 * doppler keeps secrets in files under `store/<project>/<config>/<NAME>`.
 */
function world({ clipboard = `${VALUE}\n`, workplace = 'acme', loginWorkplace = 'acme', writeToken = false, setFails = false, loginClobbers = true, existing = [] } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'secret-write-')))
  const bin = join(dir, 'bin')
  const repo = join(dir, 'repo')
  mkdirSync(bin)
  mkdirSync(repo)
  spawnSync('git', ['init', '-q', repo])
  writeFileSync(join(repo, 'fleet.config.json'), JSON.stringify({ doppler: { project: 'global', ...(workplace ? { workplace } : {}) } }))
  const scope = join(repo, '.git', 'secret-write', 'global', 'dev')
  writeFileSync(join(dir, 'clip'), clipboard)
  for (const s of existing) {
    mkdirSync(join(dir, 'store', dirname(s)), { recursive: true })
    writeFileSync(join(dir, 'store', s), 'old')
  }
  const sh = (name, body) => writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 })
  const log = `"${dir}/events"`
  sh('pbpaste', `echo pbpaste >> ${log}; cat "${dir}/clip"`)
  sh('pbcopy', `echo pbcopy >> ${log}; cat > "${dir}/clip"`)
  sh(
    'doppler',
    `
echo "doppler $* [cfgdir=$DOPPLER_CONFIG_DIR]" >> ${log}
P=global; C=dev; prev=
for a in "$@"; do
  case "$prev" in --project) P=$a ;; --config) C=$a ;; esac
  prev=$a
done
case "$1 $2" in
  "login "*) ${loginClobbers ? `printf %s "${AUTH_CODE}" > "${dir}/clip"` : ':'}; echo "Your auth code is: ${AUTH_CODE}"; exit 0 ;;
  "logout "*) echo revoked >> ${log}; exit 0 ;;
  "me --json") echo '{"type":"cli","name":"x","workplace":{"slug":"${loginWorkplace}","name":"${loginWorkplace}"}}'; exit 0 ;;
  "configure --all") ${writeToken ? `echo '{"${scope}":{"token":"dp.st.dev.FAKE"}}'` : "echo '{}'"}; exit 0 ;;
  "secrets set") ${setFails ? `cat >/dev/null; echo "Doppler Error: nope" >&2; exit 1` : `mkdir -p "${dir}/store/$P/$C"; cat > "${dir}/store/$P/$C/$3"; exit 0`} ;;
  "secrets get") [ -f "${dir}/store/$P/$C/$3" ] && { cat "${dir}/store/$P/$C/$3"; exit 0; }; echo "Doppler Error: Could not find requested secret: $3" >&2; exit 1 ;;
  "secrets delete") rm -f "${dir}/store/$P/$C/$3"; exit 0 ;;
  "projects get") [ -d "${dir}/store/$3" ] && exit 0; exit 1 ;;
  "projects create") for c in dev stg prd; do mkdir -p "${dir}/store/$3/$c"; done; exit 0 ;;
  "environments create") mkdir -p "${dir}/store/$P/$4"; exit 0 ;;
  "configs --project") printf '['; sep=; for c in $(ls "${dir}/store/$3"); do printf '%s{"name":"%s"}' "$sep" "$c"; sep=,; done; echo ']'; exit 0 ;;
esac
exit 2
`,
  )
  const run = (...args) => {
    const env = { ...process.env, CLAUDE_PROJECT_DIR: repo, PATH: `${bin}:${process.env.PATH}`, DOPPLER_CONFIG: '', DOPPLER_PROJECT: '', DOPPLER_WORKPLACE: '', CI: '', GITHUB_ACTIONS: '', SECRET_NOTIFY: '0' }
    return spawnSync(process.execPath, [SECRET_BIN, ...args], { encoding: 'utf8', env, cwd: repo })
  }
  const events = () => (existsSync(join(dir, 'events')) ? readFileSync(join(dir, 'events'), 'utf8').split('\n').filter(Boolean) : [])
  const stored = (p, c, name) => (existsSync(join(dir, 'store', p, c, name)) ? readFileSync(join(dir, 'store', p, c, name), 'utf8') : null)
  return { dir, scope, run, events, stored, clip: () => readFileSync(join(dir, 'clip'), 'utf8') }
}

/** The temp login's scope folder, from the login call. */
const loginScope = (events) => /--scope (\S+)/.exec(events.find((e) => e.startsWith('doppler login')) ?? '')?.[1]

describe('dev writes use the checkout write token', () => {
  test('set passes --scope <git dir>/secret-write/<project>/<config> when secret login installed one', () => {
    const w = world({ writeToken: true })
    const r = w.run('set', 'X_TOKEN', '--from-clipboard')
    assert.equal(r.status, 0, r.stderr)
    assert.equal(w.stored('global', 'dev', 'X_TOKEN'), VALUE)
    const set = w.events().find((e) => e.startsWith('doppler secrets set'))
    assert.ok(set.includes(`--scope ${w.scope}`), set)
    assert.ok(!w.events().some((e) => e.startsWith('doppler login')), 'no login for a dev write')
    assert.ok(!r.stdout.includes(VALUE) && !r.stderr.includes(VALUE))
  })
  test('without a write token it uses the folder token, and a failure says to run secret login', () => {
    const w = world({ setFails: true })
    const r = w.run('set', 'X_TOKEN', '--from-clipboard')
    assert.equal(r.status, 1)
    assert.ok(!w.events().find((e) => e.startsWith('doppler secrets set')).includes('--scope'))
    assert.match(r.stderr, /no read\/write token for global\/dev: the person runs `secret login`/)
  })
  test('delete removes the secret and checks it is gone', () => {
    const w = world({ writeToken: true, existing: ['global/dev/OLD'] })
    const r = w.run('delete', 'OLD')
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stdout, /OLD: DELETED {2}\(global\/dev\)/)
    assert.equal(w.stored('global', 'dev', 'OLD'), null)
    assert.ok(w.events().find((e) => e.startsWith('doppler secrets delete')).includes(`--scope ${w.scope}`))
  })
  test('delete of a missing secret says MISSING', () => {
    const r = world({ writeToken: true }).run('delete', 'NOPE')
    assert.equal(r.status, 1)
    assert.match(r.stderr, /NOPE: MISSING/)
  })
})

describe('the clipboard is never a Doppler login code or token', () => {
  test('dopplerShape', () => {
    assert.equal(dopplerShape(AUTH_CODE)?.kind, 'code')
    assert.equal(dopplerShape('lunar-ivory-candle-river-stone')?.kind, 'code')
    assert.equal(dopplerShape(['dp', 'ct', 'abcdef'].join('.'))?.kind, 'user')
    assert.equal(dopplerShape(['dp', 'pt', 'abcdef'].join('.'))?.kind, 'user')
    assert.equal(dopplerShape(['dp', 'st', 'dev', 'abcdef'].join('.'))?.kind, 'token')
    assert.equal(dopplerShape(['dp', 'sa', 'abcdef'].join('.'))?.kind, 'token')
    for (const ok of [VALUE, 'sk_live_abc', 'two_words', 'Mixed_Case_Words_Here', 'abc123def456']) assert.equal(dopplerShape(ok), null, ok)
  })
  test('an auth code in the clipboard is refused, nothing written, clipboard kept', () => {
    const w = world({ clipboard: `${AUTH_CODE}\n`, writeToken: true })
    const r = w.run('set', 'X_TOKEN', '--from-clipboard')
    assert.equal(r.status, 1)
    assert.match(r.stderr, /holds a `doppler login` auth code.*Copy the secret again/)
    assert.equal(w.stored('global', 'dev', 'X_TOKEN'), null)
    assert.equal(w.clip(), `${AUTH_CODE}\n`)
  })
  test('a Doppler user token is refused even with --doppler-token', () => {
    const w = world({ clipboard: ['dp', 'ct', 'FAKE0000'].join('.'), writeToken: true })
    const r = w.run('set', 'X_TOKEN', '--from-clipboard', '--doppler-token')
    assert.equal(r.status, 1)
    assert.match(r.stderr, /Doppler CLI\/personal token/)
  })
  test('a Doppler service token needs --doppler-token', () => {
    const token = ['dp', 'st', 'dev', 'FAKE0000'].join('.')
    assert.match(world({ clipboard: token, writeToken: true }).run('set', 'APP_DOPPLER_TOKEN', '--from-clipboard').stderr, /add --doppler-token/)
    const w = world({ clipboard: token, writeToken: true })
    const r = w.run('set', 'APP_DOPPLER_TOKEN', '--from-clipboard', '--doppler-token')
    assert.equal(r.status, 0, r.stderr)
    assert.equal(w.stored('global', 'dev', 'APP_DOPPLER_TOKEN'), token)
  })
  test('create --from-clipboard refuses an auth code too', () => {
    assert.match(world({ clipboard: AUTH_CODE, writeToken: true }).run('create', 'X_TOKEN', '--from-clipboard').stderr, /auth code/)
  })
})

describe('prod writes run a temporary login', () => {
  test('set --config prd: clipboard read first, private config dir, --no-copy, revoked, nothing left', () => {
    const w = world()
    const r = w.run('set', 'X_TOKEN', '--project', 'global', '--config', 'prd', '--from-clipboard')
    assert.equal(r.status, 0, r.stderr)
    // the fake login overwrites the clipboard with its code (what doppler did without --no-copy): the stored
    // value is still the secret, because the clipboard was read before the login started
    assert.equal(w.stored('global', 'prd', 'X_TOKEN'), VALUE)
    const ev = w.events()
    const iClip = ev.indexOf('pbpaste')
    const iLogin = ev.findIndex((e) => e.startsWith('doppler login'))
    assert.ok(iClip >= 0 && iLogin > iClip, `clipboard read before login:\n${ev.join('\n')}`)
    const login = ev[iLogin]
    assert.match(login, /--no-copy/)
    assert.match(login, /--yes/)
    const tmp = loginScope(ev)
    assert.ok(tmp && !tmp.startsWith(w.dir), tmp)
    assert.match(login, new RegExp(`cfgdir=${tmp}/config`))
    for (const e of ev.filter((x) => x.startsWith('doppler secrets'))) assert.ok(e.includes(`--scope ${tmp}`) && e.includes(`cfgdir=${tmp}/config`), e)
    assert.ok(ev.includes('revoked'), 'logout ran')
    assert.ok(!existsSync(tmp), 'temp folder removed')
    assert.match(r.stdout, /X_TOKEN: SET {2}len=\d+ {2}sha256:\w{12} {2}\(global\/prd, from the clipboard\)/)
    assert.match(r.stdout, /clipboard cleared/)
    assert.ok(!r.stdout.includes(VALUE) && !r.stderr.includes(VALUE))
  })
  test('a failed write still revokes the login', () => {
    const w = world({ setFails: true })
    const r = w.run('set', 'X_TOKEN', '--project', 'global', '--config', 'prd', '--from-clipboard')
    assert.equal(r.status, 1)
    assert.ok(w.events().includes('revoked'))
    assert.ok(!existsSync(loginScope(w.events())))
  })
  test('a login to another workplace is refused and revoked', () => {
    const w = world({ loginWorkplace: 'other' })
    const r = w.run('set', 'X_TOKEN', '--project', 'global', '--config', 'prd', '--from-clipboard')
    assert.equal(r.status, 1)
    assert.match(r.stderr, /workplace "other", not acme\. Nothing was written/)
    assert.ok(w.events().includes('revoked'))
    assert.equal(w.stored('global', 'prd', 'X_TOKEN'), null)
  })
  test('no workplace configured: refused before any login', () => {
    const w = world({ workplace: null })
    const r = w.run('set', 'X_TOKEN', '--project', 'global', '--config', 'prd', '--from-clipboard')
    assert.equal(r.status, 1)
    assert.match(r.stderr, /no Doppler workplace configured/)
    assert.ok(!w.events().some((e) => e.startsWith('doppler login')))
  })
  test('create --generate on prd: login, absent check and write in the session', () => {
    const w = world()
    const r = w.run('create', 'NEW_KEK', '--project', 'global', '--config', 'prd', '--generate', 'kek')
    assert.equal(r.status, 0, r.stderr)
    assert.match(w.stored('global', 'prd', 'NEW_KEK'), /^k1:/)
    assert.ok(!w.events().includes('pbpaste'), 'no clipboard for a generated value')
    assert.ok(w.events().includes('revoked'))
  })
  test('reads of prd stay refused from an agent shell', () => {
    const r = world().run('check', 'X', '--project', 'global', '--config', 'prd')
    assert.equal(r.status, 1)
    assert.match(r.stderr, /refusing global\/prd/)
  })
})

describe('secret create-project', () => {
  test('creates the project, adds a missing config, revokes the login', () => {
    const w = world()
    const r = w.run('create-project', 'dashboard', '--configs', 'dev,prd,preview')
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stdout, /created Doppler project dashboard; configs: /)
    for (const c of ['dev', 'prd', 'stg', 'preview']) assert.match(r.stdout, new RegExp(`configs: .*\\b${c}\\b`))
    assert.match(w.events().find((e) => e.startsWith('doppler login')), /--no-copy/)
    assert.ok(w.events().some((e) => e.startsWith('doppler environments create preview preview --project dashboard')))
    assert.ok(w.events().includes('revoked'))
  })
  test('an existing project is left alone', () => {
    const w = world({ existing: ['dashboard/dev/A'] })
    const r = w.run('create-project', 'dashboard')
    assert.equal(r.status, 1)
    assert.match(r.stderr, /dashboard already exists/)
    assert.ok(!w.events().some((e) => e.startsWith('doppler projects create')))
    assert.ok(w.events().includes('revoked'))
  })
  test('bad names are refused before any login', () => {
    for (const args of [['Bad Name'], ['ok', '--configs', 'dev,PRD!'], []]) {
      const w = world()
      assert.equal(w.run('create-project', ...args).status, 1)
      assert.ok(!w.events().some((e) => e.startsWith('doppler login')), args.join(' '))
    }
  })
})
