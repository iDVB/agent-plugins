/**
 * cred-audit against a fake HOME and a PATH with only node, sh and git: it never sees the real
 * stores, keychain or CLIs. Checks the Pulumi and R2 rows (dev state in an R2 bucket in the dev account;
 * a login or key that reaches the prod state bucket is PROD).
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const BIN = join(dirname(fileURLToPath(import.meta.url)), '..', 'tools', 'cred-audit.mjs')
const P = `${'a'.repeat(31)}1` // built at runtime: the public leak check blocks literal 32-hex ids
const D = `${'b'.repeat(31)}2`
const PROD_BUCKET = `s3://acme-prod-state?endpoint=https://${P}.r2.cloudflarestorage.com&region=auto`
const DEV_BUCKET = `s3://acme-dev-state?endpoint=https://${D}.r2.cloudflarestorage.com&region=auto`

/** `via`: 'fleet' (fleet.config.json prod/dev lists, the plugin's own config) or 'platform' (platform.config.json lanes). */
function sandbox({ pulumi, awsConfig, awsCredentials, extraDev = {}, via = Object.keys(extraDev).length ? 'platform' : 'fleet' }) {
  const root = mkdtempSync(join(tmpdir(), 'cred-audit-'))
  const home = join(root, 'home')
  const repo = join(root, 'repo')
  const bin = join(root, 'bin')
  for (const d of [home, repo, bin, join(home, '.pulumi'), join(home, '.aws')]) mkdirSync(d, { recursive: true })
  for (const [name, target] of [['node', process.execPath], ['sh', '/bin/sh'], ['git', '/usr/bin/git']]) symlinkSync(target, join(bin, name))
  if (via === 'platform') {
    writeFileSync(
      join(repo, 'platform.config.json'),
      JSON.stringify({ lanes: { prod: { cloudflareAccountId: P, pulumiBackend: PROD_BUCKET }, dev: { cloudflareAccountId: D, pulumiBackend: DEV_BUCKET, ...extraDev } } }),
    )
  } else {
    writeFileSync(
      join(repo, 'fleet.config.json'),
      JSON.stringify({ prod: { cloudflareAccountIds: [P], pulumiBackends: [PROD_BUCKET] }, dev: { cloudflareAccountIds: [D], pulumiBackends: [DEV_BUCKET] } }),
    )
  }
  if (pulumi) writeFileSync(join(home, '.pulumi', 'credentials.json'), JSON.stringify(pulumi))
  if (awsConfig) writeFileSync(join(home, '.aws', 'config'), awsConfig)
  if (awsCredentials) writeFileSync(join(home, '.aws', 'credentials'), awsCredentials)
  const r = spawnSync(process.execPath, [BIN, '--json'], { cwd: repo, encoding: 'utf8', env: { HOME: home, PATH: bin, TMPDIR: tmpdir() } })
  assert.equal(r.error, undefined)
  return { rows: JSON.parse(r.stdout), code: r.status }
}

const row = (rows, area, re) => rows.find((r) => r.area === area && re.test(`${r.item} ${r.detail}`))

describe('cred-audit (sandboxed)', () => {
  test('a stored Pulumi Cloud login is a note (Pulumi Cloud is retired: log out and revoke), not PROD', () => {
    const { rows, code } = sandbox({
      pulumi: {
        current: 'https://api.pulumi.com',
        accounts: { 'https://api.pulumi.com': { accessToken: 'fake', username: 'someone', organizations: ['someone'] } },
      },
    })
    const r = row(rows, 'pulumi', /api\.pulumi\.com/)
    assert.equal(r?.risk, 'note')
    assert.match(r.detail, /retired.*pulumi logout/)
    assert.notEqual(code, 2)
  })

  test('a login to the prod state bucket is PROD, the dev bucket is not', () => {
    const prod = sandbox({ pulumi: { current: PROD_BUCKET, accounts: {} } })
    assert.equal(row(prod.rows, 'pulumi', /current backend/)?.risk, 'PROD')
    assert.equal(prod.code, 2)
    const dev = sandbox({ pulumi: { current: DEV_BUCKET, accounts: {} } })
    assert.notEqual(row(dev.rows, 'pulumi', /current backend/)?.risk, 'PROD')
    assert.ok(!JSON.stringify(dev.rows).includes('region=auto'), 'query strings are not printed')
  })

  test('a login to the dev-platform state bucket (prod account, read from config) is PROD', () => {
    const { rows } = sandbox({ pulumi: { current: 's3://acme-dev-platform-state', accounts: {} }, extraDev: { platformPulumiBackend: 's3://acme-dev-platform-state' } })
    assert.equal(row(rows, 'pulumi', /current backend/)?.risk, 'PROD')
  })

  test('an R2 key configured for the prod account is PROD; a dev-account one is ok; no key ids printed', () => {
    const { rows } = sandbox({
      awsConfig: `[profile r2-prod]\nregion = auto\nendpoint_url = https://${P}.r2.cloudflarestorage.com\n\n[profile r2-dev]\nservices = x\ns3 =\n  endpoint_url = https://${D}.r2.cloudflarestorage.com\n`,
      awsCredentials: '[r2-prod]\naws_access_key_id = FAKEKEYIDPROD\naws_secret_access_key = fake\n\n[r2-dev]\naws_access_key_id = FAKEKEYIDDEV\naws_secret_access_key = fake\n',
    })
    assert.equal(row(rows, 'r2', /\[r2-prod\]/)?.risk, 'PROD')
    assert.match(row(rows, 'r2', /\[r2-prod\]/).detail, /prod state bucket/)
    assert.equal(row(rows, 'r2', /\[r2-dev\]/)?.risk, 'ok')
    assert.ok(!JSON.stringify(rows).includes('FAKEKEYID'), 'key ids are never printed')
  })
})
