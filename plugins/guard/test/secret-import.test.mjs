/**
 * `secret import FILE|-`, end to end with a fake doppler on PATH that keeps one file per secret: each
 * value goes to doppler on stdin (never argv, stdout or stderr), is read back and fingerprint-checked;
 * existing names are skipped unless --overwrite; prod configs are refused.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const SECRET_BIN = join(HERE, '..', 'tools', 'secret.mjs')
const SETTINGS_DIR = mkdtempSync(join(tmpdir(), 'secret-settings-'))
writeFileSync(
  join(SETTINGS_DIR, 'fleet.config.json'),
  JSON.stringify({ doppler: { project: 'global' } }),
)

// not credential-shaped, so the output redactor can't be what hides them: the command must never print them
const A = 'plain-import-value-a1b2c3'
const B = 'second value with spaces'
const fp = (v) => `sha256:${createHash('sha256').update(v).digest('hex').slice(0, 12)}`

function setup({ existing = {}, listFails = false, setFails = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'secret-import-'))
  const bin = join(dir, 'bin')
  const store = join(dir, 'store')
  mkdirSync(bin)
  mkdirSync(store)
  for (const [k, v] of Object.entries(existing)) writeFileSync(join(store, k), v)
  writeFileSync(
    join(bin, 'doppler'),
    [
      '#!/bin/sh',
      `echo "$@" >> "${dir}/doppler-argv"`,
      'if [ "$1 $2" = "secrets --only-names" ]; then',
      listFails ? '  echo "Doppler Error: no access" >&2; exit 1' : `  ls "${store}"; exit 0`,
      'fi',
      'if [ "$1 $2" = "secrets set" ]; then',
      setFails
        ? '  cat >/dev/null; echo "Doppler Error: nope" >&2; exit 1'
        : `  cat > "${store}/$3"; exit 0`,
      'fi',
      'if [ "$1 $2" = "secrets get" ]; then',
      `  [ -f "${store}/$3" ] && { cat "${store}/$3"; exit 0; }`,
      '  echo "Doppler Error: Could not find requested secret: $3" >&2; exit 1',
      'fi',
      'exit 2',
    ].join('\n'),
    { mode: 0o755 },
  )
  const run = (args, input) =>
    spawnSync(process.execPath, [SECRET_BIN, 'import', ...args], {
      encoding: 'utf8',
      input,
      env: {
        ...process.env,
        CLAUDE_PROJECT_DIR: SETTINGS_DIR,
        PATH: `${bin}:${process.env.PATH}`,
        DOPPLER_CONFIG: '',
        DOPPLER_PROJECT: '',
        CI: '',
        GITHUB_ACTIONS: '',
      },
    })
  const stored = (k) => (existsSync(join(store, k)) ? readFileSync(join(store, k), 'utf8') : null)
  const argvLog = () =>
    existsSync(join(dir, 'doppler-argv')) ? readFileSync(join(dir, 'doppler-argv'), 'utf8') : ''
  const file = (text) => {
    const p = join(dir, 'in.env')
    writeFileSync(p, text)
    return p
  }
  return { run, stored, argvLog, file }
}

const neverPrinted = (r, ...values) => {
  for (const v of values)
    assert.ok(!r.stdout.includes(v) && !r.stderr.includes(v), `value printed: ${v}`)
}

describe('secret import', () => {
  test('a .env file: each value on stdin, read back, only NAME/len/fingerprint printed', () => {
    const t = setup()
    const r = t.run([t.file(`# comment\nexport API_A=${A}\n\nAPI_B="${B}"\n`), '--config', 'dev'])
    assert.equal(r.status, 0, r.stderr)
    assert.equal(t.stored('API_A'), A)
    assert.equal(t.stored('API_B'), B)
    assert.match(r.stdout, new RegExp(`API_A: SET {2}len=${A.length} {2}${fp(A)}`))
    assert.match(r.stdout, /set 2, skipped 0 existing and 0 empty {2}\(global\/dev\)/)
    neverPrinted(r, A, B)
    assert.ok(!t.argvLog().includes(A), 'value never in argv')
  })

  test('stdin with -', () => {
    const t = setup()
    const r = t.run(['-'], `API_A=${A}\n`)
    assert.equal(r.status, 0, r.stderr)
    assert.equal(t.stored('API_A'), A)
    neverPrinted(r, A)
  })

  test('quotes, escapes, comments and multi-line values', () => {
    const t = setup()
    const r = t.run(
      ['-'],
      `S1='lit $X # not a comment'\nS2="a\\nb \\"q\\""\nS3=bare # trailing comment\nS4="line1\nline2"\n`,
    )
    assert.equal(r.status, 0, r.stderr)
    assert.equal(t.stored('S1'), 'lit $X # not a comment')
    assert.equal(t.stored('S2'), 'a\nb "q"')
    assert.equal(t.stored('S3'), 'bare')
    assert.equal(t.stored('S4'), 'line1\nline2')
  })

  test('existing names are skipped, --overwrite replaces them', () => {
    const t = setup({ existing: { API_A: 'old-value-xyz' } })
    let r = t.run(['-'], `API_A=${A}\nAPI_B=Xy9-plain2\n`)
    assert.equal(r.status, 0, r.stderr)
    assert.equal(t.stored('API_A'), 'old-value-xyz')
    assert.match(r.stdout, /API_A: EXISTS/)
    assert.match(r.stdout, /set 1, skipped 1 existing/)
    r = t.run(['-', '--overwrite'], `API_A=${A}\n`)
    assert.equal(r.status, 0, r.stderr)
    assert.equal(t.stored('API_A'), A)
  })

  test('--dry-run writes nothing', () => {
    const t = setup()
    const r = t.run(['-', '--dry-run'], `API_A=${A}\n`)
    assert.equal(r.status, 0, r.stderr)
    assert.equal(t.stored('API_A'), null)
    assert.match(r.stdout, new RegExp(`API_A: would set {2}len=${A.length} {2}${fp(A)}`))
    assert.ok(!/secrets set/.test(t.argvLog()))
    neverPrinted(r, A)
  })

  test('empty values are skipped', () => {
    const t = setup()
    const r = t.run(['-'], 'EMPTY_ONE=\n')
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stdout, /EMPTY_ONE: EMPTY/)
    assert.equal(t.stored('EMPTY_ONE'), null)
  })

  test('a list failure stops before any write (cannot tell what exists)', () => {
    const t = setup({ listFails: true })
    const r = t.run(['-'], `API_A=${A}\n`)
    assert.equal(r.status, 2)
    assert.match(r.stderr, /can't tell which names exist/)
    assert.equal(t.stored('API_A'), null)
  })

  test('a failed write never echoes the value from doppler errors', () => {
    const t = setup({ setFails: true })
    const r = t.run(['-'], `API_A=${A}\n`)
    assert.equal(r.status, 1)
    neverPrinted(r, A)
  })

  test('bad lines, bad names and duplicates are refused before any write, without echoing the line', () => {
    const t = setup()
    let r = t.run(['-'], `API_A=${A}\njust some text ${A}\n`)
    assert.equal(r.status, 1)
    assert.match(r.stderr, /line 2: not NAME=value/)
    neverPrinted(r, A)
    r = t.run(['-'], `lower_case=${A}\n`)
    assert.equal(r.status, 1)
    assert.match(r.stderr, /not a secret name/)
    r = t.run(['-'], `API_A=${A}\nAPI_A=x\n`)
    assert.equal(r.status, 1)
    assert.match(r.stderr, /API_A is on lines 1 and 2/)
    assert.equal(t.stored('API_A'), null)
  })

  test('prod configs are refused', () => {
    const t = setup()
    const r = t.run(['-', '--project', 'global', '--config', 'prd'], `API_A=${A}\n`)
    assert.equal(r.status, 1)
    assert.match(r.stderr, /import writes dev configs only/)
    assert.equal(t.argvLog(), '')
  })

  test('a value on the command line is not a source', () => {
    const t = setup()
    const r = t.run([`API_A=${A}`])
    assert.equal(r.status, 1)
    assert.equal(t.stored('API_A'), null)
  })
})
