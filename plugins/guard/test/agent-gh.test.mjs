import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { generateKeyPairSync, createVerify } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { appJwt, appSettings, GIT_CONFIG } from '../tools/agent-gh.mjs'

const BIN = join(dirname(fileURLToPath(import.meta.url)), '..', 'tools', 'agent-gh.mjs')
const APP = { name: 'test-agent', appId: '42', doppler: { project: 'test-agent', config: 'local' }, secrets: { privateKey: 'TEST_AGENT_KEY' } }

function repo(settings) {
  const dir = mkdtempSync(join(tmpdir(), 'agent-gh-repo-'))
  writeFileSync(join(dir, 'fleet.config.json'), JSON.stringify(settings))
  return dir
}

function run(args, { settings = { github: { agentApp: APP } }, env = {} } = {}) {
  const dir = repo(settings)
  try {
    const r = spawnSync(process.execPath, [BIN, ...args], {
      encoding: 'utf8',
      cwd: dir,
      env: { ...process.env, CLAUDE_PROJECT_DIR: dir, AGENT_GH_REPO: 'o/r', GITHUB_ACTIONS: '', ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    return { status: r.status, out: `${r.stdout}${r.stderr}` }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('refuses to run in GitHub Actions (no CI job acts as the App)', () => {
  const r = run(['status'], { env: { GITHUB_ACTIONS: 'true' } })
  assert.equal(r.status, 2)
  assert.match(r.out, /GitHub Actions/)
})

test('setup is human-only (agent shell)', () => {
  const r = run(['setup'], { env: { CLAUDECODE: '1' } })
  assert.equal(r.status, 2)
  assert.match(r.out, /yourself in a terminal/)
})

test('no github.agentApp: "not set up yet", exit 3, and it says to use plain gh', () => {
  const r = run(['pr', 'list'], { settings: {} })
  assert.equal(r.status, 3)
  assert.match(r.out, /not set up yet/)
  assert.match(r.out, /plain gh\/git/)
})

test('App key unreadable: "not set up yet" naming the Doppler config, never the human login', () => {
  const scope = mkdtempSync(join(tmpdir(), 'agent-gh-scope-'))
  const bin = mkdtempSync(join(tmpdir(), 'agent-gh-bin-'))
  // a doppler that can't read the config, and a gh that would prove a fallback ran
  writeFileSync(join(bin, 'doppler'), '#!/bin/sh\necho "Using DOPPLER_CONFIG_DIR from the environment." >&2\necho "Doppler Error: you do not have access" >&2\nexit 1\n', { mode: 0o755 })
  writeFileSync(join(bin, 'gh'), `#!/bin/sh\necho FELL_BACK\n`, { mode: 0o755 })
  try {
    const r = run(['pr', 'list'], { env: { AGENT_GH_DOPPLER_SCOPE: scope, PATH: `${bin}:/usr/bin:/bin` } })
    assert.equal(r.status, 3)
    assert.match(r.out, /not set up yet/)
    assert.match(r.out, /test-agent\/local/)
    assert.match(r.out, /you do not have access/)
    assert.doesNotMatch(r.out, /FELL_BACK/)
  } finally {
    rmSync(scope, { recursive: true, force: true })
    rmSync(bin, { recursive: true, force: true })
  }
})

test('settings: scope dir default and override, permissions passed through', () => {
  const a = appSettings({ github: { agentApp: { ...APP, permissions: { contents: 'write' } } } }, {}, '/h')
  assert.equal(a.scopeDir, '/h/.config/agent-gh/test-agent')
  assert.deepEqual(a.permissions, { contents: 'write' })
  assert.equal(appSettings({ github: { agentApp: { ...APP, scopeDir: '~/x' } } }, {}, '/h').scopeDir, '/h/x')
  assert.equal(appSettings({ github: { agentApp: APP } }, { AGENT_GH_DOPPLER_SCOPE: '/s' }, '/h').scopeDir, '/s')
  assert.equal(appSettings({}), null)
})

test('the App JWT is RS256 over a PKCS#1 key, iss = app id', () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const pem = privateKey.export({ type: 'pkcs1', format: 'pem' })
  const jwt = appJwt({ appId: '42', key: pem }, 1000)
  const [h, p, s] = jwt.split('.')
  assert.deepEqual(JSON.parse(Buffer.from(p, 'base64url')), { iat: 940, exp: 1540, iss: '42' })
  assert.ok(createVerify('RSA-SHA256').update(`${h}.${p}`).verify(publicKey, Buffer.from(s, 'base64url')))
})

test('git config clears the human helpers before adding the App one, and rewrites ssh', () => {
  assert.equal(GIT_CONFIG[0], 'credential.helper=')
  assert.ok(GIT_CONFIG.some((c) => c.includes('$AGENT_GH_TOKEN')))
  assert.ok(!GIT_CONFIG.some((c) => /ghs_|github_pat_/.test(c)), 'no token in argv')
  assert.ok(GIT_CONFIG.includes('url.https://github.com/.insteadOf=git@github.com:'))
})
