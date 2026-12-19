/**
 * #75: a read that fails is never "missing". `secret check` says UNKNOWN (exit 2) when it can't read the config,
 * MISSING (exit 1) only when Doppler read it and the name isn't there; `secret create` writes only in that case,
 * with a generated value that is never printed. Fake doppler on PATH.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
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
const EXISTING = 'existing-plain-value-41af'

/** state: 'absent' (Doppler reads the config, the name isn't there), 'present', or 'unreadable' (fetch fails). */
function setup(state) {
  const dir = mkdtempSync(join(tmpdir(), 'secret-create-'))
  const bin = join(dir, 'bin')
  spawnSync('mkdir', [bin])
  if (state === 'present') writeFileSync(join(dir, 'stored'), EXISTING)
  writeFileSync(
    join(bin, 'doppler'),
    [
      '#!/bin/sh',
      `echo "$@" >> "${dir}/doppler-argv"`,
      'if [ "$1 $2" = "secrets set" ]; then',
      `  cat > "${dir}/stored"; echo set > "${dir}/set-ran"; exit 0`,
      'fi',
      'if [ "$1 $2" = "secrets get" ]; then',
      `  if [ -f "${dir}/stored" ]; then cat "${dir}/stored"; exit 0; fi`,
      state === 'noisy'
        ? '  echo "Using DOPPLER_CONFIG_DIR from the environment. To disable this, use --no-read-env." >&2; echo "Doppler Error: Unable to fetch secrets. You do not have access to this config" >&2; exit 1'
        : state === 'unreadable'
        ? '  echo "Doppler Error: Unable to fetch secrets. You do not have access to this config" >&2; exit 1'
        : '  echo "Doppler Error: Could not find requested secret: $3" >&2; exit 1',
      'fi',
      'exit 2',
      '',
    ].join('\n'),
    { mode: 0o755 },
  )
  const run = (...args) => {
    const env = { ...process.env, CLAUDE_PROJECT_DIR: SETTINGS_DIR, PATH: `${bin}:${process.env.PATH}`, DOPPLER_CONFIG: '', DOPPLER_PROJECT: '', CI: '', GITHUB_ACTIONS: '' }
    return spawnSync(process.execPath, [SECRET_BIN, ...args], { encoding: 'utf8', env })
  }
  const stored = () => (existsSync(join(dir, 'stored')) ? readFileSync(join(dir, 'stored'), 'utf8') : null)
  const setRan = () => existsSync(join(dir, 'set-ran'))
  return { run, stored, setRan }
}

const T = ['--project', 'app', '--config', 'dev']

describe('secret check: MISSING vs UNKNOWN (#75)', () => {
  test('absent name: MISSING, exit 1', () => {
    const { run } = setup('absent')
    const r = run('check', 'APP_KEK', ...T)
    assert.equal(r.status, 1)
    assert.match(r.stdout, /^APP_KEK: MISSING {2}\(app\/dev\)$/m)
  })
  test('unreadable config: UNKNOWN with the reason, exit 2, never MISSING', () => {
    const { run } = setup('unreadable')
    const r = run('check', 'APP_KEK', ...T)
    assert.equal(r.status, 2)
    assert.match(r.stdout, /APP_KEK: UNKNOWN {2}\(app\/dev\) {2}could not read: Doppler Error: Unable to fetch secrets/)
    assert.doesNotMatch(r.stdout, /MISSING/)
  })
  test('one unknown among set names still exits 2', () => {
    const { run } = setup('unreadable')
    assert.equal(run('check', 'A_NAME', 'B_NAME', ...T).status, 2)
  })
  test('fingerprint says UNKNOWN, not MISSING, when it cannot read', () => {
    const { run } = setup('unreadable')
    assert.match(run('fingerprint', 'APP_KEK', ...T).stdout, /APP_KEK: UNKNOWN \(could not read\)/)
  })
})

describe('secret create (#75)', () => {
  test('absent: writes a generated token via stdin, prints SET only', () => {
    const { run, stored } = setup('absent')
    const r = run('create', 'AUTH_OPS_TOKEN', ...T, '--generate', 'token')
    assert.equal(r.status, 0, r.stderr)
    const value = stored()
    assert.match(value, /^[A-Za-z0-9_-]{43}$/)
    assert.ok(!r.stdout.includes(value) && !r.stderr.includes(value), 'value never printed')
    assert.match(r.stdout, /^AUTH_OPS_TOKEN: SET {2}len=43 {2}sha256:[0-9a-f]{12} {2}\(app\/dev, generated token\)$/m)
  })
  test('absent: --generate kek is a k1: keyring entry', () => {
    const { run, stored } = setup('absent')
    const r = run('create', 'APP_KEK', ...T, '--generate', 'kek')
    assert.equal(r.status, 0, r.stderr)
    assert.match(stored(), /^k1:[A-Za-z0-9_-]{43}$/)
  })
  test('--kid names the generated key', () => {
    const { run, stored } = setup('absent')
    const r = run('create', 'APP_KEK_NEXT', ...T, '--generate', 'kek', '--kid', 'k2')
    assert.equal(r.status, 0, r.stderr)
    const value = stored()
    assert.match(value, /^k2:[A-Za-z0-9_-]{43}$/)
    assert.ok(!r.stdout.includes(value) && !r.stderr.includes(value), 'value never printed')
    assert.match(r.stdout, /\(app\/dev, generated kek k2\)$/m)
  })
  test('a bad or misplaced --kid is refused, never echoed, nothing written', () => {
    const { run, setRan } = setup('absent')
    for (const kid of ['K2', 'k2:abc', 'a,b', 'k'.repeat(17), '']) {
      const r = run('create', 'APP_KEK', ...T, '--generate', 'kek', '--kid', kid)
      assert.equal(r.status, 1, kid)
      assert.match(r.stderr, /--kid takes 1-16 of/)
      if (kid) assert.ok(!r.stderr.includes(kid), 'id not echoed')
    }
    assert.match(run('create', 'APP_KEK', ...T, '--generate', 'kek', '--kid').stderr, /--kid takes 1-16 of/)
    assert.match(run('create', 'APP_KEK', ...T, '--generate', 'token', '--kid', 'k2').stderr, /--kid goes with --generate kek only/)
    assert.match(run('create', 'APP_KEK', ...T, '--from-clipboard', '--kid', 'k2').stderr, /--kid goes with --generate kek only/)
    assert.equal(setRan(), false)
  })
  test('present: refuses, never writes, keeps the old value', () => {
    const { run, stored, setRan } = setup('present')
    const r = run('create', 'APP_KEK', ...T, '--generate', 'kek')
    assert.equal(r.status, 1)
    assert.match(r.stderr, /APP_KEK already exists in app\/dev \(SET {2}len=\d+ {2}sha256:[0-9a-f]{12}\): not overwriting/)
    assert.ok(!r.stderr.includes(EXISTING) && !r.stdout.includes(EXISTING), 'existing value never printed')
    assert.equal(setRan(), false)
    assert.equal(stored(), EXISTING)
  })
  test('unreadable: refuses with exit 2 and never writes (the #75 overwrite)', () => {
    const { run, setRan } = setup('unreadable')
    const r = run('create', 'APP_KEK', ...T, '--generate', 'kek')
    assert.equal(r.status, 2)
    assert.match(r.stderr, /could not read app\/dev .*can't tell whether APP_KEK exists\. Nothing was written\./)
    assert.equal(setRan(), false)
  })
  test('needs exactly one value source, and a known generator', () => {
    const { run, setRan } = setup('absent')
    assert.notEqual(run('create', 'APP_KEK', ...T).status, 0)
    assert.notEqual(run('create', 'APP_KEK', ...T, '--generate', 'kek', '--from-clipboard').status, 0)
    const bad = run('create', 'APP_KEK', ...T, '--generate', 'password')
    assert.notEqual(bad.status, 0)
    assert.match(bad.stderr, /--generate takes kek or token/)
    assert.equal(setRan(), false)
  })
  test('refuses a value-shaped name (NAME=value)', () => {
    const { run, setRan } = setup('absent')
    assert.notEqual(run('create', 'APP_KEK=abc', ...T, '--generate', 'kek').status, 0)
    assert.equal(setRan(), false)
  })
})

test('the reason shown is the real error, not the Doppler environment notice before it', () => {
  const r = setup('noisy').run('check', 'APP_KEK', '--project', 'app', '--config', 'dev')
  assert.equal(r.status, 2)
  assert.match(r.stdout, /could not read: Doppler Error: Unable to fetch secrets/)
  assert.doesNotMatch(r.stdout, /DOPPLER_CONFIG_DIR/)
})
