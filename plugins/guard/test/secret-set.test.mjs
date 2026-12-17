/**
 * `secret set NAME --from-clipboard`, end to end with fake pbpaste / pbcopy / doppler on PATH:
 * the value goes clipboard → doppler stdin, never to stdout/stderr or argv; the stored fingerprint
 * is checked; the clipboard is cleared.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import * as fsx from 'node:fs'
import * as osx from 'node:os'
import * as pathx from 'node:path'

// the repo settings the tool reads (fleet.config.json), isolated from this checkout's
const SETTINGS_DIR = fsx.mkdtempSync(pathx.join(osx.tmpdir(), 'secret-settings-'))
fsx.writeFileSync(pathx.join(SETTINGS_DIR, 'fleet.config.json'), JSON.stringify({ doppler: { project: 'global' } }))

const HERE = dirname(fileURLToPath(import.meta.url))
const SECRET_BIN = join(HERE, '..', 'tools', 'secret.mjs')
// not credential-shaped, so the output redactor can't be what hides it: the command must never print it
const VALUE = 'plain-test-value-7c1d9e'

function setup({ clipboard = `${VALUE}\n`, storeDiffers = false, setFails = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'secret-set-'))
  const bin = join(dir, 'bin')
  spawnSync('mkdir', [bin])
  writeFileSync(join(dir, 'clip'), clipboard)
  const sh = (name, body) => writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 })
  sh('pbpaste', `cat "${dir}/clip"`)
  sh('pbcopy', `cat > "${dir}/clip"; echo cleared > "${dir}/pbcopy-ran"`)
  sh(
    'doppler',
    [
      `echo "$@" >> "${dir}/doppler-argv"`,
      'if [ "$1 $2" = "secrets set" ]; then',
      setFails ? `  cat >/dev/null; echo "Doppler Error: invalid value ${VALUE}" >&2; exit 1` : `  cat > "${dir}/stored"; exit 0`,
      'fi',
      'if [ "$1 $2" = "secrets get" ]; then',
      storeDiffers ? '  printf %s "something-else"; exit 0' : `  cat "${dir}/stored"; exit 0`,
      'fi',
      'exit 2',
    ].join('\n'),
  )
  const run = (...args) => {
    const env = { ...process.env, CLAUDE_PROJECT_DIR: SETTINGS_DIR, PATH: `${bin}:${process.env.PATH}`, DOPPLER_CONFIG: '', DOPPLER_PROJECT: '', CI: '', GITHUB_ACTIONS: '', SECRET_NOTIFY: '0' }
    return spawnSync(process.execPath, [SECRET_BIN, 'set', ...args], { encoding: 'utf8', env })
  }
  return { dir, run }
}

const fp = (v) => `sha256:${createHash('sha256').update(v).digest('hex').slice(0, 12)}`

describe('secret set --from-clipboard', () => {
  test('stores the clipboard via stdin, prints only SET/len/fingerprint, clears the clipboard', () => {
    const { dir, run } = setup()
    const r = run('CLOUDFLARE_API_TOKEN', '--project', 'global', '--config', 'dev', '--from-clipboard')
    assert.equal(r.status, 0, r.stderr)
    assert.equal(readFileSync(join(dir, 'stored'), 'utf8'), VALUE, 'the trailing newline is dropped')
    assert.ok(!r.stdout.includes(VALUE) && !r.stderr.includes(VALUE), 'value never printed')
    assert.ok(!readFileSync(join(dir, 'doppler-argv'), 'utf8').includes(VALUE), 'value never in argv')
    assert.match(r.stdout, new RegExp(`CLOUDFLARE_API_TOKEN: SET {2}len=${VALUE.length} {2}${fp(VALUE)} {2}\\(global/dev, from the clipboard\\)`))
    assert.match(r.stdout, /clipboard cleared/)
    assert.equal(readFileSync(join(dir, 'clip'), 'utf8'), '')
  })
  test('--keep-clipboard leaves it', () => {
    const { dir, run } = setup()
    const r = run('X_TOKEN', '--from-clipboard', '--keep-clipboard')
    assert.equal(r.status, 0, r.stderr)
    assert.ok(!existsSync(join(dir, 'pbcopy-ran')))
  })
  test('a fingerprint mismatch on read-back fails and keeps the clipboard', () => {
    const { dir, run } = setup({ storeDiffers: true })
    const r = run('X_TOKEN', '--from-clipboard')
    assert.equal(r.status, 1)
    assert.match(r.stderr, /read back as sha256:\w+, not the clipboard's sha256:\w+/)
    assert.ok(!existsSync(join(dir, 'pbcopy-ran')))
  })
  test('a doppler error is scrubbed of the value', () => {
    const { run } = setup({ setFails: true })
    const r = run('X_TOKEN', '--from-clipboard')
    assert.equal(r.status, 1)
    assert.ok(!r.stderr.includes(VALUE))
    assert.match(r.stderr, /REDACTED:CLIPBOARD/)
  })
  test('refuses an empty clipboard, a missing flag, a NAME=value; prd needs a workplace for its temporary login', () => {
    assert.match(setup({ clipboard: '\n' }).run('X_TOKEN', '--from-clipboard').stderr, /clipboard is empty/)
    assert.match(setup().run('X_TOKEN').stderr, /--from-clipboard is the only value source/)
    assert.match(setup().run('X_TOKEN=abc', '--from-clipboard').stderr, /not a secret name/)
    const prd = setup().run('X_TOKEN', '--config', 'prd', '--from-clipboard')
    assert.equal(prd.status, 1)
    assert.match(prd.stderr, /no Doppler workplace configured/)
  })
})
