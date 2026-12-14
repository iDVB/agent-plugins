/**
 * #229: `secret login` and `secret` reads in a repo with a Doppler project per service (`doppler.projects`) and
 * deploy specs that name their sources in an env map. No repo-wide dev config is assumed. A fake doppler on PATH
 * keeps its state in a JSON file: which scope holds which token, and which config each token reads.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { appConfigs, specSources } from '../tools/lib/app-tokens.mjs'
import { dopplerSettings, projectPairs } from '../tools/lib/env.mjs'
import { defaultPair, loginPlan, readArgs } from '../tools/lib/login-plan.mjs'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const SECRET_BIN = join(HERE, '..', 'tools', 'secret.mjs')

describe('doppler.projects', () => {
  test('pairs: "p/c", bare "p" (devConfig), objects with a path; junk and escaping paths dropped; first wins', () => {
    assert.deepEqual(projectPairs(['api/dev_local', 'web', { project: 'jobs', config: 'dev', path: './services/jobs/' }, { project: 'root', path: '.' }, 'api/dev_local', 'bad name', { project: 'x', path: '../out' }, { project: 'y', path: '/abs' }, 7], 'dev'), [
      { project: 'api', config: 'dev_local', path: null },
      { project: 'web', config: 'dev', path: null },
      { project: 'jobs', config: 'dev', path: 'services/jobs' },
      { project: 'root', config: 'dev', path: '.' },
    ])
    assert.deepEqual(projectPairs(undefined), [])
    assert.deepEqual(dopplerSettings({ doppler: { devConfig: 'dev2', projects: ['a'] } }).projects, [{ project: 'a', config: 'dev2', path: null }])
  })
})

describe('env-map specs', () => {
  test('sources come from `sources` and from env maps, by env var or by stage; prod keys and string values skipped', () => {
    const spec = {
      sources: [{ project: 'shared', config: 'dev' }],
      env: {
        API_KEY: { project: 'api', config: 'dev' },
        LITERAL: 'api/dev',
        dev: { DB_URL: { project: 'db', configByStage: { dev: 'dev', prod: 'prd' } } },
        prod: { DB_URL: { project: 'db-prod-only', config: 'dev' } },
        list: [{ project: 'queue', configByLane: { dev: 'dev_q', prod: 'prd' } }],
      },
    }
    assert.deepEqual(specSources(spec).map((s) => s.project), ['shared', 'api', 'db', 'queue'])
    assert.deepEqual(specSources(spec, ['other']).map((s) => s.project), ['shared'])
    assert.deepEqual(specSources(null), [])
  })

  test('appConfigs reads env-map specs: dev configs only, a custom envKeys, no own project in a projects-only repo', () => {
    const root = mkdtempSync(join(tmpdir(), 'envmap-'))
    writeFileSync(join(root, 'fleet.config.json'), '{}')
    mkdirSync(join(root, 'svc', 'a'), { recursive: true })
    mkdirSync(join(root, 'svc', 'b'), { recursive: true })
    writeFileSync(join(root, 'svc', 'a', 'deploy.json'), JSON.stringify({ env: { TOKEN: { project: 'svc-a', configByStage: { dev: 'dev', prod: 'prd' } }, OTHER: { project: 'global', config: 'prd' } } }))
    writeFileSync(join(root, 'svc', 'b', 'deploy.json'), JSON.stringify({ vars: { X: { project: 'svc-b', config: 'dev' } } }))
    const settings = { doppler: { projects: ['svc-a'] } }
    assert.deepEqual(appConfigs(root, { specFiles: ['deploy.json'] }, settings), [{ project: 'svc-a', config: 'dev', name: 'DOPPLER_TOKEN_SVC_A_DEV' }])
    assert.deepEqual(appConfigs(root, { specFiles: ['deploy.json'], envKeys: ['vars'] }, settings).map((a) => `${a.project}/${a.config}`), ['svc-b/dev'])
  })
})

describe('login plan', () => {
  const root = '/r'
  const gitDir = '/r/.git'
  test('repo-wide dev config: unchanged (folder token, app tokens stored there, write tokens)', () => {
    const d = dopplerSettings({ doppler: { project: 'shared', appTokens: { specFiles: ['x'] } } })
    const apps = [{ project: 'api', config: 'dev', name: 'DOPPLER_TOKEN_API_DEV' }]
    const plan = loginPlan(root, d, {}, { gitDir, apps })
    assert.deepEqual(plan.folder, { project: 'shared', config: 'dev' })
    assert.deepEqual(plan.reads, [])
    assert.deepEqual(plan.stored, apps)
    assert.deepEqual(plan.writes.map((w) => w.scope), ['/r/.git/secret-write/shared/dev', '/r/.git/secret-write/api/dev'])
  })
  test('projects only: no folder token, a read token per pair (path scope or git-dir read scope), spec configs read too', () => {
    const d = dopplerSettings({ doppler: { projects: ['api/dev', { project: 'web', path: 'apps/web' }], appTokens: { specFiles: ['x'] } } })
    const apps = [
      { project: 'api', config: 'dev', name: 'A' },
      { project: 'jobs', config: 'dev', name: 'J' },
    ]
    const plan = loginPlan(root, d, {}, { gitDir, apps })
    assert.equal(plan.folder, null)
    assert.deepEqual(plan.stored, [])
    assert.deepEqual(
      plan.reads.map((r) => [`${r.project}/${r.config}`, r.scope, r.fromSpec]),
      [
        ['api/dev', '/r/.git/secret-read/api/dev', false],
        ['web/dev', '/r/apps/web', false],
        ['jobs/dev', '/r/.git/secret-read/jobs/dev', true],
      ],
    )
    assert.deepEqual(plan.writes.map((w) => `${w.project}/${w.config}`), ['api/dev', 'web/dev', 'jobs/dev'])
    assert.deepEqual(plan.refused, [])
  })
  test('a pair at path "." is the folder token; prod/platform pairs are refused', () => {
    const d = dopplerSettings({ doppler: { projects: [{ project: 'core', path: '.' }, 'global/prd', 'x/dev-platform', 'y/stg'], forbiddenConfigs: ['stg'] } })
    const plan = loginPlan(root, d, { doppler: { forbiddenConfigs: ['stg'] } }, { gitDir, apps: [] })
    assert.deepEqual(plan.folder, { project: 'core', config: 'dev' })
    assert.deepEqual(plan.reads, [])
    assert.deepEqual(plan.refused.map((p) => `${p.project}/${p.config}`), ['global/prd', 'x/dev-platform', 'y/stg'])
  })
  test('defaultPair: doppler.project first, else the deepest pair path holding cwd, else the only pair', () => {
    const d = dopplerSettings({ doppler: { projects: [{ project: 'web', path: 'apps/web' }, { project: 'admin', path: 'apps/web/admin', config: 'dev_a' }, 'api'] } })
    assert.deepEqual(defaultPair(d, root, '/r/apps/web/src'), { project: 'web', config: 'dev' })
    assert.deepEqual(defaultPair(d, root, '/r/apps/web/admin/x'), { project: 'admin', config: 'dev_a' })
    assert.equal(defaultPair(d, root, '/r/apps/webby'), null)
    assert.deepEqual(defaultPair(dopplerSettings({ doppler: { projects: ['api'] } }), root, '/r'), { project: 'api', config: 'dev' })
    assert.deepEqual(defaultPair(dopplerSettings({ doppler: { project: 'shared', projects: ['api'] } }), root, '/r'), { project: 'shared', config: 'dev' })
  })
  test('readArgs: --scope only when that scope holds a token; the folder config reads ambiently', () => {
    const d = dopplerSettings({ doppler: { project: 'shared', projects: [{ project: 'web', path: 'apps/web' }, 'api'] } })
    const scoped = new Set(['/r/apps/web', '/r/.git/secret-read/api/dev'])
    assert.deepEqual(readArgs('web', 'dev', d, root, scoped, gitDir), ['--scope', '/r/apps/web'])
    assert.deepEqual(readArgs('api', 'dev', d, root, scoped, gitDir), ['--scope', '/r/.git/secret-read/api/dev'])
    assert.deepEqual(readArgs('api', 'dev', d, root, new Set(), gitDir), [])
    assert.deepEqual(readArgs('shared', 'dev', d, root, scoped, gitDir), [])
    assert.deepEqual(readArgs(null, 'dev', d, root, scoped, gitDir), [])
  })
})

/**
 * A git checkout with fleet.config.json, a deploy spec with an env map, and a fake doppler. State: `tokens`
 * maps a scope to `{ type, name, reads: "project/config" }`; secrets live in `secrets["project/config"]`.
 */
function world({ doppler, tokens = {}, secrets = {} }) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'secret-login-')))
  const bin = join(dir, 'bin')
  const repo = join(dir, 'repo')
  mkdirSync(bin)
  mkdirSync(join(repo, 'apps', 'web'), { recursive: true })
  spawnSync('git', ['init', '-q', repo])
  writeFileSync(join(repo, 'fleet.config.json'), JSON.stringify({ doppler }))
  writeFileSync(join(repo, 'apps', 'web', 'deploy.json'), JSON.stringify({ env: { JOBS_TOKEN: { project: 'jobs', configByStage: { dev: 'dev', prod: 'prd' } } } }))
  const fill = (s) => s.replaceAll('<repo>', repo)
  const state = join(dir, 'state.json')
  writeFileSync(state, JSON.stringify({ tokens: Object.fromEntries(Object.entries(tokens).map(([k, v]) => [fill(k), v])), secrets }))
  writeFileSync(
    join(bin, 'doppler'),
    `#!/usr/bin/env node
const fs = require('node:fs')
const a = process.argv.slice(2)
fs.appendFileSync(${JSON.stringify(join(dir, 'events'))}, 'doppler ' + a.join(' ') + '\\n')
const st = JSON.parse(fs.readFileSync(${JSON.stringify(state)}, 'utf8'))
const opt = (f) => { const i = a.indexOf(f); return i === -1 ? undefined : a[i + 1] }
const scope = opt('--scope') ?? process.cwd()
const tok = st.tokens[scope]
const cmd = a.filter((x) => !x.startsWith('--')).slice(0, 2).join(' ')
if (a[0] === 'configure' && a.includes('--all')) { console.log(JSON.stringify(Object.fromEntries(Object.keys(st.tokens).map((k) => [k, { token: 'dp.st.FAKE' }])))); process.exit(0) }
if (a[0] === 'me') { if (!tok) { console.error('Doppler Error: not logged in'); process.exit(1) } console.log(JSON.stringify({ type: tok.type, name: tok.name, workplace: { slug: 'acme', name: 'acme' } })); process.exit(0) }
if (cmd === 'secrets' || a[0] === 'secrets' && a.includes('--only-names')) {
  const want = opt('--project') + '/' + opt('--config')
  if (!tok || (tok.type === 'service_token' && tok.reads !== want)) { console.error('Doppler Error: forbidden'); process.exit(1) }
  console.log(JSON.stringify(Object.fromEntries((st.secrets[want] ?? []).map((n) => [n, {}])))); process.exit(0)
}
process.exit(2)
`,
    { mode: 0o755 },
  )
  const run = (args, cwd = repo) =>
    spawnSync(process.execPath, [SECRET_BIN, ...args], {
      encoding: 'utf8',
      cwd,
      env: { ...process.env, CLAUDE_PROJECT_DIR: cwd, PATH: `${bin}:${process.env.PATH}`, DOPPLER_CONFIG: '', DOPPLER_PROJECT: '', DOPPLER_WORKPLACE: '', DOPPLER_TOKEN: '', CI: '', GITHUB_ACTIONS: '' },
    })
  const events = () => (existsSync(join(dir, 'events')) ? readFileSync(join(dir, 'events'), 'utf8').split('\n').filter(Boolean) : [])
  return { repo, run, events }
}

const PROJECTS = { workplace: 'acme', projects: ['api/dev', { project: 'web', path: 'apps/web' }], appTokens: { specFiles: ['deploy.json'] } }
const svc = (name, reads) => ({ type: 'service_token', name, reads })

describe('secret login --status, projects only (fake doppler)', () => {
  test('every service config has its read token: exit 0, no folder token needed', () => {
    const w = world({
      doppler: PROJECTS,
      tokens: {
        '<repo>/.git/secret-read/api/dev': svc('t-api', 'api/dev'),
        '<repo>/apps/web': svc('t-web', 'web/dev'),
        '<repo>/.git/secret-read/jobs/dev': svc('t-jobs', 'jobs/dev'),
        '<repo>/.git/secret-write/api/dev': svc('w', 'api/dev'),
        '<repo>/.git/secret-write/web/dev': svc('w', 'web/dev'),
        '<repo>/.git/secret-write/jobs/dev': svc('w', 'jobs/dev'),
      },
      secrets: { 'api/dev': ['A'], 'web/dev': ['B', 'C'], 'jobs/dev': [] },
    })
    const r = w.run(['login', '--status'])
    assert.equal(r.status, 0, r.stdout + r.stderr)
    assert.match(r.stdout, /folder: no repo-wide config/)
    assert.match(r.stdout, /read api\/dev: readable \(1 names\); service token "t-api"/)
    assert.match(r.stdout, /apps\/web\/ web\/dev: readable \(2 names\)/)
    assert.match(r.stdout, /read jobs\/dev: readable \(0 names\)/)
    assert.match(r.stdout, /dev write tokens \(secret set\): 3\/3/)
    assert.ok(!w.events().some((e) => e.includes('login') && !e.includes('--status') && e.startsWith('doppler login')))
  })
  test('a missing read token exits 1 and names it', () => {
    const w = world({ doppler: PROJECTS, tokens: { '<repo>/apps/web': svc('t-web', 'web/dev') }, secrets: { 'web/dev': [] } })
    const r = w.run(['login', '--status'])
    assert.equal(r.status, 1, r.stdout + r.stderr)
    assert.match(r.stdout, /read api\/dev: no token here/)
    assert.match(r.stdout, /missing: api\/dev, web\/dev, jobs\/dev/)
  })
  test('a user login at a read scope, or one that reaches prod, exits 2', () => {
    const w = world({ doppler: { workplace: 'acme', projects: ['api/dev'] }, tokens: { '<repo>/.git/secret-read/api/dev': { type: 'cli', name: 'me' } }, secrets: { 'api/dev': [], 'api/prd': [] } })
    const r = w.run(['login', '--status'])
    assert.equal(r.status, 2, r.stdout + r.stderr)
    assert.match(r.stdout, /USER LOGIN/)
    assert.match(r.stdout, /api\/prd: READABLE/)
  })
  test('a prod pair is refused; no project at all says what to configure', () => {
    const w = world({ doppler: { projects: ['global/prd'] } })
    const r = w.run(['login', '--status'])
    assert.equal(r.status, 1)
    assert.match(r.stderr, /names a prod or platform config \(global\/prd\)/)
    const none = world({ doppler: {} }).run(['login', '--status'])
    assert.match(none.stderr, /no doppler\.project or doppler\.projects/)
  })
  test('from an agent shell it refuses to log in, before any doppler call', () => {
    const w = world({ doppler: PROJECTS })
    const r = w.run(['login'])
    assert.equal(r.status, 2)
    assert.match(r.stderr, /run this yourself in a terminal/)
    assert.ok(!w.events().some((e) => e.startsWith('doppler login') || e.includes('tokens create')))
  })
})

describe('secret reads, projects only (fake doppler)', () => {
  const tokens = { '<repo>/.git/secret-read/api/dev': svc('t-api', 'api/dev'), '<repo>/apps/web': svc('t-web', 'web/dev') }
  const secrets = { 'api/dev': ['API_KEY'], 'web/dev': ['WEB_KEY'] }
  test('inside a pair path the default is that pair, read with its own scope', () => {
    const w = world({ doppler: PROJECTS, tokens, secrets })
    const r = w.run(['ls'], join(w.repo, 'apps', 'web'))
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stdout, /WEB_KEY/)
    const ls = w.events().find((e) => e.startsWith('doppler secrets'))
    assert.ok(ls.includes('--project web --config dev') && ls.includes(`--scope ${join(w.repo, 'apps', 'web')}`), ls)
  })
  test('--project names a pair: its config is the default and its read scope is used', () => {
    const w = world({ doppler: PROJECTS, tokens, secrets })
    const r = w.run(['ls', '--project', 'api'])
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stdout, /API_KEY/)
    assert.ok(w.events().find((e) => e.startsWith('doppler secrets')).includes(`--scope ${join(w.repo, '.git', 'secret-read', 'api', 'dev')}`))
  })
})
