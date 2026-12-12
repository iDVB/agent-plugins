import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { AGENT_ENV_VARS } from '../tools/lib/env.mjs'
import * as fsx from 'node:fs'
import * as osx from 'node:os'
import * as pathx from 'node:path'

// the repo settings the tool reads (fleet.config.json), isolated from this checkout's
const SETTINGS_DIR = fsx.mkdtempSync(pathx.join(osx.tmpdir(), 'secret-settings-'))
fsx.writeFileSync(pathx.join(SETTINGS_DIR, 'fleet.config.json'), JSON.stringify({ doppler: { project: 'global', export: { project: 'sync', vendors: ['cloudflare'] } } }))

const HERE = dirname(fileURLToPath(import.meta.url))
const SECRET_BIN = join(HERE, '..', 'tools', 'secret.mjs')
const FIXTURE_VALUE = 'fixture-value-never-read-3e7a'

/**
 * A fake `doppler` on PATH. State: { "<project>/<config>": { NAME: value } }. Every call is
 * logged (argv + stdin) so the test can prove export never asks for a value.
 */
const FAKE = `#!/usr/bin/env node
const fs = require('node:fs')
const dir = process.env.FAKE_DOPPLER_DIR
const state = JSON.parse(fs.readFileSync(dir + '/state.json', 'utf8'))
const args = process.argv.slice(2)
const opt = (n) => args[args.indexOf('--' + n) + 1]
const stdin = process.stdin.isTTY ? '' : (() => { try { return fs.readFileSync(0, 'utf8') } catch { return '' } })()
fs.appendFileSync(dir + '/calls.log', JSON.stringify({ args, stdin }) + '\\n')
const at = opt('project') + '/' + opt('config')
const table = (o) => Object.entries(o).map(([k, v]) => '│ ' + k + ' │ ' + v + ' │').join('\\n') + '\\n'
if (args[0] === 'secrets' && args.includes('--only-names')) {
  if (!state[at]) { process.stderr.write('Doppler Error: Could not find requested config\\n'); process.exit(1) }
  process.stdout.write('│ NAME │\\n' + Object.keys(state[at]).map((k) => '│ ' + k + ' │').join('\\n') + '\\n')
} else if (args[0] === 'secrets' && args[1] === 'set') {
  state[at] = { ...state[at], [args[2]]: stdin }
  process.stdout.write(table(state[at]))
} else if (args[0] === 'secrets' && args[1] === 'delete') {
  delete state[at][args[2]]
  process.stdout.write(table(state[at]))
} else { process.stderr.write('fake doppler: unexpected ' + args.join(' ') + '\\n'); process.exit(2) }
fs.writeFileSync(dir + '/state.json', JSON.stringify(state))
`

let dir
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'secret-export-'))
  writeFileSync(join(dir, 'doppler'), FAKE)
  chmodSync(join(dir, 'doppler'), 0o755)
  writeFileSync(
    join(dir, 'state.json'),
    JSON.stringify({
      'web/prd': { SITE_BASIC_AUTH: FIXTURE_VALUE, API_TOKEN: FIXTURE_VALUE },
      'sync/cloudflare': { OTHER__KEY: '${other.prd.KEY}' },
    }),
  )
  writeFileSync(join(dir, 'calls.log'), '')
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

// Exporting from a prd config is human/CI only (secret refuses it in an agent shell), so these
// run as GitHub Actions with the agent-harness variables cleared (isCI ignores CI=true and any agent
// shell); the last test checks the refusal.
function secret(...args) {
  return run({ GITHUB_ACTIONS: 'true', ...Object.fromEntries(AGENT_ENV_VARS.map((n) => [n, ''])) }, ...args)
}

function run(extraEnv, ...args) {
  const r = spawnSync(process.execPath, [SECRET_BIN, 'export', ...args], {
    encoding: 'utf8',
    env: { ...process.env, CLAUDE_PROJECT_DIR: SETTINGS_DIR, PATH: `${dir}:${process.env.PATH}`, FAKE_DOPPLER_DIR: dir, ...extraEnv },
  })
  const out = `${r.stdout}${r.stderr}`
  assert.ok(!out.includes(FIXTURE_VALUE), 'export must never print a value')
  return { status: r.status, out }
}
const state = () => JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'))
const calls = () =>
  readFileSync(join(dir, 'calls.log'), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l))

function assertNoValueRead() {
  for (const c of calls()) {
    assert.ok(!c.args.includes('get') && !c.args.includes('--plain') && !c.args.includes('download'), c.args.join(' '))
  }
}

test('export writes the reference key into sync/cloudflare via stdin', () => {
  const r = secret('web/prd', 'SITE_BASIC_AUTH', '--to', 'cloudflare')
  assert.equal(r.status, 0, r.out)
  assert.match(r.out, /WEB__SITE_BASIC_AUTH/)
  assert.equal(state()['sync/cloudflare'].WEB__SITE_BASIC_AUTH, '${web.prd.SITE_BASIC_AUTH}')
  const set = calls().find((c) => c.args[1] === 'set')
  assert.deepEqual(set.args, ['secrets', 'set', 'WEB__SITE_BASIC_AUTH', '--project', 'sync', '--config', 'cloudflare'])
  assert.equal(set.stdin, '${web.prd.SITE_BASIC_AUTH}')
  assertNoValueRead()
})

test('a hyphenated project maps to an underscore prefix', () => {
  const s = state()
  s['my-app/prd'] = { API_KEY: FIXTURE_VALUE }
  writeFileSync(join(dir, 'state.json'), JSON.stringify(s))
  assert.equal(secret('my-app/prd', 'API_KEY', '--to', 'cloudflare').status, 0)
  assert.equal(state()['sync/cloudflare'].MY_APP__API_KEY, '${my-app.prd.API_KEY}')
})

test('export refuses a source key that does not exist (and writes nothing)', () => {
  const r = secret('web/prd', 'NOPE', '--to', 'cloudflare')
  assert.equal(r.status, 1)
  assert.match(r.out, /MISSING/)
  assert.equal(calls().some((c) => c.args[1] === 'set'), false)
})

test('export refuses bad input', () => {
  for (const args of [
    ['web/prd', 'SITE_BASIC_AUTH'], // no --to
    ['web/prd', 'SITE_BASIC_AUTH', '--to', 'github'], // vendor not implemented
    ['web/prd', 'SITE_BASIC_AUTH', '--to', 'aws'],
    ['web', 'SITE_BASIC_AUTH', '--to', 'cloudflare'],
    ['sync/cloudflare', 'OTHER__KEY', '--to', 'cloudflare'],
    ['web/prd', 'lower', '--to', 'cloudflare'],
    ['web/prd', 'A__B', '--to', 'cloudflare'],
    ['web/prd', 'DOPPLER_TOKEN', '--to', 'cloudflare'],
    ['web/prd', 'SITE_BASIC_AUTH', 'EXTRA', '--to', 'cloudflare'],
  ]) {
    assert.equal(secret(...args).status, 1, args.join(' '))
  }
  assert.equal(calls().some((c) => c.args[1] === 'set' || c.args[1] === 'delete'), false)
})

test('--remove deletes only the reference key', () => {
  secret('web/prd', 'SITE_BASIC_AUTH', '--to', 'cloudflare')
  const r = secret('web/prd', 'SITE_BASIC_AUTH', '--to', 'cloudflare', '--remove')
  assert.equal(r.status, 0, r.out)
  assert.deepEqual(Object.keys(state()['sync/cloudflare']), ['OTHER__KEY'])
  assert.equal(state()['web/prd'].SITE_BASIC_AUTH, FIXTURE_VALUE)
  assert.equal(secret('web/prd', 'SITE_BASIC_AUTH', '--to', 'cloudflare', '--remove').status, 1)
  assertNoValueRead()
})

test('--list prints sync key names only', () => {
  secret('web/prd', 'API_TOKEN', '--to', 'cloudflare')
  const r = secret('--list')
  assert.equal(r.status, 0, r.out)
  assert.match(r.out, /^WEB__API_TOKEN$/m)
  assert.match(r.out, /^OTHER__KEY$/m)
  assert.ok(!r.out.includes('${'), 'list shows names, not references')
  assertNoValueRead()
})

test('an agent shell (no CI, no terminal) cannot export from a prd config', () => {
  const r = run({ CI: '', GITHUB_ACTIONS: '', CLAUDECODE: '1' }, 'web/prd', 'SITE_BASIC_AUTH', '--to', 'cloudflare')
  assert.equal(r.status, 1)
  assert.match(r.out, /refusing web\/prd/)
  assert.equal(state()['sync/cloudflare'].WEB__SITE_BASIC_AUTH, undefined)
})
