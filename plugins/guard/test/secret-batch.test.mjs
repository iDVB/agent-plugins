/**
 * #479: `secret batch` (one temporary login for a listed plan), `secret touch` and `secret clipboard`, end to end
 * with fake doppler / pbpaste / pbcopy / osascript on PATH.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const SECRET_BIN = join(HERE, '..', 'tools', 'secret.mjs')
const AUTH_CODE = 'velvet_otter_quietly_jumps'

/**
 * doppler keeps secrets in `store/<project>/<config>/<NAME>`. The clipboard is `clip`; when pbcopy is handed an
 * empty value (the batch clearing it), the next line of `queue` lands on the clipboard: the person copying.
 */
function world({ queue = [], existing = {}, clipboard = '' } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'secret-batch-')))
  const bin = join(dir, 'bin')
  const repo = join(dir, 'repo')
  mkdirSync(bin)
  mkdirSync(repo)
  spawnSync('git', ['init', '-q', repo])
  writeFileSync(join(repo, 'fleet.config.json'), JSON.stringify({ doppler: { project: 'global', workplace: 'acme' } }))
  writeFileSync(join(dir, 'clip'), clipboard)
  writeFileSync(join(dir, 'queue'), queue.map((v) => `${v}\n`).join(''))
  for (const [path, value] of Object.entries(existing)) {
    mkdirSync(join(dir, 'store', dirname(path)), { recursive: true })
    writeFileSync(join(dir, 'store', path), value)
  }
  const sh = (name, body) => writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 })
  const log = `"${dir}/events"`
  sh('pbpaste', `echo pbpaste >> ${log}; cat "${dir}/clip"`)
  sh(
    'pbcopy',
    `echo pbcopy >> ${log}; v=$(cat); if [ -z "$v" ] && [ -s "${dir}/queue" ]; then head -n 1 "${dir}/queue" > "${dir}/clip"; tail -n +2 "${dir}/queue" > "${dir}/q2"; mv "${dir}/q2" "${dir}/queue"; else printf %s "$v" > "${dir}/clip"; fi`,
  )
  sh('osascript', `echo "osascript $*" >> ${log}`)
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
  "login "*) echo "Your auth code is:"; echo "${AUTH_CODE}"; exit 0 ;;
  "logout "*) echo revoked >> ${log}; exit 0 ;;
  "me --json") echo '{"type":"cli","name":"x","workplace":{"slug":"acme","name":"acme"}}'; exit 0 ;;
  "configure --all") echo '{}'; exit 0 ;;
  "secrets set") mkdir -p "${dir}/store/$P/$C"; cat > "${dir}/store/$P/$C/$3"; echo "set $P/$C/$3=$(cat "${dir}/store/$P/$C/$3")" >> "${dir}/writes"; exit 0 ;;
  "secrets get") [ -f "${dir}/store/$P/$C/$3" ] && { cat "${dir}/store/$P/$C/$3"; exit 0; }; echo "Doppler Error: Could not find requested secret: $3" >&2; exit 1 ;;
  "secrets delete") rm -f "${dir}/store/$P/$C/$3"; echo "delete $P/$C/$3" >> "${dir}/writes"; exit 0 ;;
esac
exit 2
`,
  )
  const run = (args, input) => {
    const env = { ...process.env, CLAUDE_PROJECT_DIR: repo, PATH: `${bin}:${process.env.PATH}`, DOPPLER_CONFIG: '', DOPPLER_PROJECT: '', DOPPLER_WORKPLACE: '', CI: '', GITHUB_ACTIONS: '', SECRET_NOTIFY: '' }
    return spawnSync(process.execPath, [SECRET_BIN, ...args], { encoding: 'utf8', env, cwd: repo, input })
  }
  const lines = (f) => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), 'utf8').split('\n').filter(Boolean) : [])
  const stored = (path) => (existsSync(join(dir, 'store', path)) ? readFileSync(join(dir, 'store', path), 'utf8') : null)
  return { dir, run, events: () => lines('events'), writes: () => lines('writes'), stored, clip: () => readFileSync(join(dir, 'clip'), 'utf8') }
}

const logins = (w) => w.events().filter((e) => e.startsWith('doppler login')).length
const revoked = (w) => w.events().filter((e) => e === 'revoked').length

describe('secret batch', () => {
  test('one login for many prod writes; each set asks for a fresh copy; revoked at the end', () => {
    const w = world({
      queue: ['value-one-aaaa', 'value-two-bbbb'],
      existing: { 'web/prd/OLD_KEY': '${shared.prd.KEY}', 'web/prd/GONE': 'x-gone-value', 'api/prd/HOOKED': 'hooked-value' },
      clipboard: 'stale-clipboard-value',
    })
    const plan = ['# moving the key', 'set A_KEY web/prd', 'set B_KEY api/prd', 'move OLD_KEY web/prd api/prd', 'delete GONE web/prd', 'touch HOOKED api/prd'].join('\n')
    const r = w.run(['batch', '-'], plan)
    assert.equal(r.status, 0, r.stderr)
    assert.equal(logins(w), 1, 'one login for the whole plan')
    assert.equal(revoked(w), 1)
    assert.equal(w.stored('web/prd/A_KEY'), 'value-one-aaaa', 'a stale clipboard is never stored')
    assert.equal(w.stored('api/prd/B_KEY'), 'value-two-bbbb')
    assert.equal(w.stored('api/prd/OLD_KEY'), '${shared.prd.KEY}', 'raw: the reference stays a reference')
    assert.equal(w.stored('web/prd/OLD_KEY'), null)
    assert.equal(w.stored('web/prd/GONE'), null)
    assert.equal(w.stored('api/prd/HOOKED'), 'hooked-value', 'touch ends on the original')
    const hooked = w.writes().filter((l) => l.startsWith('set api/prd/HOOKED'))
    assert.equal(hooked.length, 2, 'touch is two updates')
    assert.match(hooked[0], /=secret-touch-/)
    assert.ok(!w.writes().some((l) => l === 'delete api/prd/HOOKED'), 'touch never deletes')
    assert.match(r.stdout, /5 ops, 5 on prod/)
    assert.match(r.stdout, /all 5 done/)
    assert.equal(w.clip(), '', 'clipboard cleared after the last set')
    for (const v of ['value-one-aaaa', 'value-two-bbbb', 'hooked-value', 'x-gone-value']) assert.ok(!(r.stdout + r.stderr).includes(v), `${v} never printed`)
  })

  test('the login code is repeated on its own line and in a notification', () => {
    const w = world({ existing: { 'web/prd/X': 'x-value-1234' } })
    const r = w.run(['batch', '-'], 'delete X web/prd')
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stderr, new RegExp(`>>> Doppler login code: ${AUTH_CODE}`))
    // notifications are macOS only
    if (process.platform === 'darwin') assert.ok(w.events().some((e) => e.startsWith('osascript') && e.includes(AUTH_CODE)), w.events().join('\n'))
  })

  test('preflight: a missing source stops the plan before any login write', () => {
    const w = world({ existing: { 'web/prd/HERE': 'here-value' } })
    const r = w.run(['batch', '-'], 'delete HERE web/prd\nmove NOPE web/prd api/prd')
    assert.equal(r.status, 1)
    assert.match(r.stderr, /preflight: NOPE: MISSING.*Nothing was written/)
    assert.deepEqual(w.writes(), [])
    assert.equal(revoked(w), 1)
  })

  test('a plan with a value, a bad op or a bad pair is refused before any login', () => {
    for (const plan of ['set A_KEY=abc web/prd', 'rename A web/prd', 'set A_KEY web', 'copy A web/prd', 'copy A web/prd web/prd', '']) {
      const w = world()
      const r = w.run(['batch', '-'], plan)
      assert.equal(r.status, 1, plan)
      assert.match(r.stderr, /Nothing was written/, plan)
      assert.equal(logins(w), 0, plan)
    }
  })

  test('--dry-run prints the plan and marks a prod → non-prod copy', () => {
    const w = world()
    const r = w.run(['batch', '-', '--dry-run'], 'copy K web/prd web/dev')
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stdout, /copy K {2}web\/prd → web\/dev {2}\[prod → non-prod/)
    assert.equal(logins(w), 0)
  })

  test('a Doppler login code on the clipboard is not taken as the value; it times out', () => {
    const w = world({ queue: [AUTH_CODE] })
    const r = w.run(['batch', '-', '--wait', '5'], 'set A_KEY web/prd')
    assert.equal(r.status, 1)
    assert.match(r.stderr, /holds a `doppler login` auth code/)
    assert.match(r.stderr, /no value for A_KEY was copied within 5s/)
    assert.equal(w.stored('web/prd/A_KEY'), null)
    assert.equal(revoked(w), 1)
  })

  test('dev-only plans need no login', () => {
    const w = world({ existing: { 'global/dev/D': 'dev-value-1' } })
    const r = w.run(['batch', '-'], 'copy D global/dev global/stg')
    assert.equal(r.status, 0, r.stderr)
    assert.equal(logins(w), 0)
    assert.equal(w.stored('global/stg/D'), 'dev-value-1')
  })
})

describe('secret touch', () => {
  test('NAME, prod: one login, throwaway then the raw original', () => {
    const w = world({ existing: { 'web/prd/REF': '${shared.prd.KEY}' } })
    const r = w.run(['touch', 'REF', '--project', 'web', '--config', 'prd'])
    assert.equal(r.status, 0, r.stderr)
    assert.equal(logins(w), 1)
    assert.equal(w.stored('web/prd/REF'), '${shared.prd.KEY}')
    assert.ok(w.events().some((e) => e.startsWith('doppler secrets get REF --plain --raw')))
  })
})

describe('secret clipboard', () => {
  const kind = (clipboard) => {
    const w = world({ clipboard })
    const r = w.run(['clipboard'])
    assert.equal(r.status, 0, r.stderr)
    assert.ok(!w.events().some((e) => e.startsWith('doppler')), 'no Doppler call')
    if (clipboard.trim()) assert.ok(!r.stdout.includes(clipboard.trim()), 'never the value')
    return r.stdout
  }
  test('names the kind, never the value', () => {
    assert.match(kind(''), /EMPTY/)
    assert.match(kind(AUTH_CODE), /auth code.*refused by set/)
    assert.match(kind('dp.st.dev.abcdefghijklmnopqrstuvwxyz'), /Doppler token.*--doppler-token/)
    assert.match(kind(`ghp_${'a'.repeat(36)}`), /looks like GITHUB_TOKEN/)
    assert.match(kind('just some text'), /text \(no known credential shape\).*len=14.*sha256:.*contains spaces/)
  })
})
