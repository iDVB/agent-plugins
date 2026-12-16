/**
 * #464: `secret run` scrubs every value it injected, by exact match, from the child's stdout and stderr, even when the
 * value has no known shape (a crash that dumps request headers). Fake doppler on PATH; the values are fake.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { redact } from '../secret-guard/lib/patterns.mjs'
import { lineRedactor, valueVariants } from '../secret-guard/lib/stream.mjs'

const SECRET_BIN = join(dirname(fileURLToPath(import.meta.url)), '..', 'tools', 'secret.mjs')
// No known shape: only the exact-match scrub can hide it.
const PLAIN = 'plainvalue0123456789abcdefplain'
const MULTI = 'line-one-of-a-multiline-secret\nline-two-of-a-multiline-secret'

function setup({ download = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'secret-run-'))
  const bin = join(dir, 'bin')
  mkdirSync(bin)
  writeFileSync(join(dir, 'fleet.config.json'), JSON.stringify({ doppler: { project: 'global' } }))
  const json = JSON.stringify({ APP_SECRET: PLAIN, CERT: MULTI, DOPPLER_PROJECT: 'global-project-name', PORT: '8080' })
  writeFileSync(
    join(bin, 'doppler'),
    `#!/bin/sh
if [ "$1 $2" = "secrets download" ]; then ${download ? `printf '%s' '${json}'; exit 0` : 'exit 1'}; fi
if [ "$1" = "run" ]; then
  while [ "$1" != "--" ]; do shift; done; shift
  APP_SECRET='${PLAIN}' exec "$@"
fi
exit 2
`,
    { mode: 0o755 },
  )
  return (...cmd) =>
    spawnSync(process.execPath, [SECRET_BIN, 'run', '--project', 'global', '--config', 'dev', '--', ...cmd], {
      encoding: 'utf8',
      env: { ...process.env, CLAUDE_PROJECT_DIR: dir, PATH: `${bin}:${process.env.PATH}`, DOPPLER_CONFIG: '', DOPPLER_PROJECT: '', CI: '', GITHUB_ACTIONS: '' },
    })
}

test('an injected value printed by a crashing child is scrubbed from stdout and stderr; exit code kept', () => {
  const run = setup()
  const r = run('sh', '-c', `echo "out $APP_SECRET"; echo "headers: { 'x-thing': '$APP_SECRET' }" >&2; exit 3`)
  assert.equal(r.status, 3)
  assert.ok(!r.stdout.includes(PLAIN) && !r.stderr.includes(PLAIN), 'value leaked')
  assert.match(r.stdout, /out «REDACTED:KNOWN_SECRET»/)
  assert.match(r.stderr, /«REDACTED:KNOWN_SECRET»/)
})

test('Doppler names and short values are not treated as secrets', () => {
  const r = setup()('sh', '-c', 'echo global-project-name 8080')
  assert.equal(r.stdout.trim(), 'global-project-name 8080')
})

test('when the values cannot be listed, it still runs, says so, and redacts by shape', () => {
  const r = setup({ download: false })('sh', '-c', 'echo ok')
  assert.equal(r.status, 0)
  assert.equal(r.stdout.trim(), 'ok')
  assert.match(r.stderr, /redacted by shape only/)
})

test('variants: JSON-escaped and each long line of a multi-line value', () => {
  const v = valueVariants([MULTI, 'short'])
  const out = []
  const s = lineRedactor((t) => out.push(t), { extraValues: v })
  s.push(`${JSON.stringify(MULTI)}\nline-two-of-a-multiline-secret\n`)
  s.end()
  assert.ok(!out.join('').includes('line-one') && !out.join('').includes('line-two'), out.join(''))
})

test('the Cloudflare Access secret shape and credential headers in any case are redacted', () => {
  const fake = `cfast_${'a1B2'.repeat(12)}`
  assert.ok(!redact(`token ${fake}`).text.includes(fake))
  const hex = 'ab12'.repeat(16)
  for (const line of [
    `headers: { 'cf-access-client-secret': '${hex}', accept: '*/*' }`,
    `CF-Access-Client-Secret: ${hex}`,
    `"x-api-key":"${hex}"`,
    `cookie: session=${hex}`,
  ])
    assert.ok(!redact(line).text.includes(hex), line)
  assert.equal(redact('accept: text/html').text, 'accept: text/html')
})
