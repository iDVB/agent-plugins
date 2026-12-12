import assert from 'node:assert/strict'
import { test } from 'node:test'

import { findStructural, redact } from '../secret-guard/lib/patterns.mjs'

// secret-guard:allow-file — every token below is synthetic test data, not a credential.
const FAKE = {
  doppler: ['dp', 'st', 'dev', `${'Ab3d'.repeat(10)}`].join('.'),
  pulumi: `pul-${'a1b2c3d4'.repeat(5)}`,
  slack: `${'xo'}xb-${'1234567890'}-${'AbCdEfGh'.repeat(3)}`,
  github: `ghp_${'A1b2C3d4'.repeat(5)}`,
  aws: `${'AK'}IA${'ABCD2345'.repeat(2)}`,
  jwt: [`${'ey'}J${'hbGciOiJI'.repeat(2)}`, `${'ey'}J${'zdWIiOiIx'.repeat(2)}`, 'c2lnbmF0dXJlXzEyMzQ'].join('.'),
}

test('structural tokens are replaced, not merely flagged', () => {
  for (const [name, value] of Object.entries(FAKE)) {
    const { text, hits } = redact(`prefix ${value} suffix`)
    assert.ok(!text.includes(value), `${name}: raw value survived redaction`)
    assert.ok(text.includes('«REDACTED:'), `${name}: no marker emitted`)
    assert.ok(hits.length > 0, `${name}: no hit recorded`)
  }
})

test('a token split across lines is still caught line-by-line', () => {
  const { text } = redact(`line one\nTOKEN=${FAKE.doppler}\nline three`)
  assert.ok(!text.includes(FAKE.doppler))
  assert.ok(text.includes('line one') && text.includes('line three'))
})

test('contextual assignment keeps the key visible and drops the value', () => {
  const { text } = redact('CLOUDFLARE_API_TOKEN=s3cr3tvalue-abcdefghijklmnop')
  assert.ok(text.startsWith('CLOUDFLARE_API_TOKEN='), 'key should survive')
  assert.ok(!text.includes('s3cr3tvalue-abcdefghijklmnop'))
})

test('Authorization headers are scrubbed', () => {
  const { text } = redact('> Authorization: Bearer abcdef1234567890abcdef')
  assert.ok(!text.includes('abcdef1234567890abcdef'))
  assert.ok(text.includes('Authorization: Bearer'))
})

test('private key blocks are removed whole', () => {
  const pem = '-----BEGIN RSA PRIVATE KEY-----\nMIIEfake/lines+here==\n-----END RSA PRIVATE KEY-----'
  const { text } = redact(pem)
  assert.ok(!text.includes('MIIEfake'))
})

test('placeholders and already-redacted text are left alone', () => {
  for (const s of ['TOKEN=${CLOUDFLARE_API_TOKEN}', 'API_KEY=<your-key-here>', 'SECRET=«REDACTED:SECRET_VALUE»', 'PASSWORD=xxxxxxxxxxxxxxxx']) {
    const { text, hits } = redact(s)
    assert.equal(text, s, `mutated a placeholder: ${s}`)
    assert.equal(hits.length, 0)
  }
})

test('ordinary build output is not mangled', () => {
  const noisy = [
    'nx run web-app:build  [existing outputs match the cache, left as is]',
    'added 1243 packages in 18s',
    'commit 20a51ec4b8f3c2d1e0a9b8c7d6e5f4a3b2c1d0e9',
    'sha256:9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
    'https://example.com/health?site=web-app',
  ].join('\n')
  const { text, hits } = redact(noisy)
  assert.equal(text, noisy, 'benign output was altered')
  assert.equal(hits.length, 0, `false positives: ${JSON.stringify(hits)}`)
})

test('findStructural ignores contextual-only matches', () => {
  assert.equal(findStructural('PASSWORD=hunter2hunter2hunter2').length, 0)
  assert.ok(findStructural(`x ${FAKE.doppler}`).length > 0)
})

test('known values passed in explicitly are scrubbed verbatim', () => {
  const { text } = redact('the value is correct-horse-battery-staple', {
    extraValues: ['correct-horse-battery-staple'],
  })
  assert.ok(!text.includes('correct-horse'))
})
