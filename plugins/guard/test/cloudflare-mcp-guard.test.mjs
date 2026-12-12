import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

import { accountsFrom, decide, shortName } from '../scripts/cloudflare-mcp-guard.mjs'

const HOOK = fileURLToPath(new URL('../scripts/cloudflare-mcp-guard.mjs', import.meta.url))
const PROD = 'a'.repeat(32)
const DEV = 'b'.repeat(32)
const STATE = 'c'.repeat(32)
const UNKNOWN = 'd'.repeat(32)
const CONFIG = {
  $comment: `ids in a comment (${'e'.repeat(32)}) don't count`,
  cloudflareAccountId: PROD,
  stateAccount: { cloudflareAccountId: STATE },
  lanes: {
    prod: { cloudflareAccountId: PROD, pulumiBackend: `s3://p?endpoint=https://${STATE}.r2.cloudflarestorage.com` },
    dev: { cloudflareAccountId: DEV, pulumiBackend: `s3://d?endpoint=https://${DEV}.r2.cloudflarestorage.com` },
  },
}
const ACCOUNTS = accountsFrom(CONFIG)
const O = (t) => `mcp__cloudflare-observability__${t}`
const QUERY = { query: { queryId: 'q', view: 'events', timeframe: { reference: 'now', offset: '-1h' } } }

describe('cloudflare-mcp-guard: accounts from platform.config.json', () => {
  it('dev is lanes.dev; prod, state and R2-endpoint ids are off-limits', () => {
    assert.equal(ACCOUNTS.dev, DEV)
    assert.deepEqual(ACCOUNTS.offLimits.sort(), [PROD, STATE].sort())
  })
  it('no config: no dev id', () => {
    assert.deepEqual(accountsFrom(null), { dev: null, offLimits: [] })
  })
})

describe('cloudflare-mcp-guard: decide', () => {
  it('allows the observability read tools with account_id = dev', () => {
    for (const tool of ['workers_list', 'workers_get_worker', 'query_worker_observability', 'observability_keys', 'observability_values']) {
      assert.equal(decide(O(tool), { ...QUERY, scriptName: 'hub-api', account_id: DEV }, ACCOUNTS, {}), null, tool)
    }
    assert.equal(decide(O('workers_list'), { account_id: DEV.toUpperCase() }, ACCOUNTS, {}), null)
  })

  it('allows docs tools and accounts_list without an account', () => {
    assert.equal(decide(O('search_cloudflare_documentation'), { query: 'durable objects' }, ACCOUNTS, {}), null)
    assert.equal(decide('mcp__cloudflare-docs__migrate_pages_to_workers_guide', {}, ACCOUNTS, {}), null)
    assert.equal(decide(O('accounts_list'), {}, ACCOUNTS, {}), null)
  })

  it('denies prod, state and an unknown account id', () => {
    for (const id of [PROD, STATE, UNKNOWN]) {
      assert.match(decide(O('query_worker_observability'), { ...QUERY, account_id: id }, ACCOUNTS, {}), /denied.*Ask the human/, id)
    }
    // an off-limits id anywhere in the input, even next to the dev id
    assert.match(decide(O('query_worker_observability'), { query: { filters: [{ key: 'x', value: PROD.toUpperCase() }] }, account_id: DEV }, ACCOUNTS, {}), /names Cloudflare account/)
    // docs tools too
    assert.ok(decide(O('search_cloudflare_documentation'), { query: `account ${STATE}` }, ACCOUNTS, {}))
  })

  it('denies an account-scoped call with no account unless set_active_account chose dev this session', () => {
    const state = {}
    assert.match(decide(O('workers_list'), {}, ACCOUNTS, state), /names no account/)
    assert.ok(decide(O('set_active_account'), { activeAccountId: PROD }, ACCOUNTS, state))
    assert.ok(decide(O('set_active_account'), { activeAccountId: UNKNOWN }, ACCOUNTS, state))
    assert.ok(decide(O('set_active_account'), {}, ACCOUNTS, state))
    assert.ok(decide(O('set_active_account'), { activeAccountId: DEV, other: UNKNOWN }, ACCOUNTS, state))
    assert.equal(state.activeAccount, undefined)
    assert.match(decide(O('workers_list'), {}, ACCOUNTS, state), /names no account/)
    assert.equal(decide(O('set_active_account'), { activeAccountId: DEV }, ACCOUNTS, state), null)
    assert.equal(state.activeAccount, DEV)
    assert.equal(decide(O('workers_list'), {}, ACCOUNTS, state), null)
    // dev active, but an explicit non-dev account_id still loses
    assert.ok(decide(O('workers_list'), { account_id: UNKNOWN }, ACCOUNTS, state))
  })

  it('denies worker code on any account', () => {
    assert.match(decide(O('workers_get_worker_code'), { scriptName: 'hub-api', account_id: DEV }, ACCOUNTS, {}), /Worker source/)
    assert.ok(decide(O('workers_get_worker_code'), { scriptName: 'hub-api' }, ACCOUNTS, { activeAccount: DEV }))
  })

  it('denies tools it has no rule for, on any Cloudflare server name', () => {
    for (const name of ['mcp__cloudflare-bindings__kv_namespace_create', 'mcp__cloudflare-bindings__d1_database_query', 'mcp__cloudflare-builds__workers_builds_list_builds', 'mcp__cloudflare-api__execute', 'mcp__claude_ai_Cloudflare__search', O('workers_delete')]) {
      assert.match(decide(name, { account_id: DEV }, ACCOUNTS, { activeAccount: DEV }), /no rule/, name)
    }
  })

  it('fails closed: malformed input, no dev id', () => {
    for (const input of [null, undefined, 'x', [DEV], 3]) assert.match(decide(O('workers_list'), input, ACCOUNTS, {}), /isn't an object/)
    assert.match(decide(O('workers_list'), { account_id: DEV }, { dev: null, offLimits: [] }, {}), /no dev Cloudflare account/)
    assert.equal(decide(O('search_cloudflare_documentation'), { query: 'x' }, { dev: null, offLimits: [] }, {}), null)
  })
})

describe('cloudflare-mcp-guard: hook process', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cf-mcp-guard-'))
  writeFileSync(join(dir, 'platform.config.json'), JSON.stringify(CONFIG))
  writeFileSync(join(dir, 'fleet.config.json'), JSON.stringify({ packs: ['cloudflare'] }))
  const session = `test-${process.pid}-${Date.now()}`
  const run = (raw, env = {}) => {
    const r = spawnSync(process.execPath, [HOOK], { input: raw, encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: dir, ...env } })
    assert.equal(r.status, 0, r.stderr)
    return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput : null
  }
  const event = (tool, input) => JSON.stringify({ hook_event_name: 'PreToolUse', session_id: session, cwd: dir, tool_name: O(tool), tool_input: input })

  it('allows dev, denies prod, keeps set_active_account across calls', () => {
    assert.equal(run(event('workers_list', { account_id: DEV })), null)
    assert.equal(run(event('workers_list', { account_id: PROD })).permissionDecision, 'deny')
    assert.equal(run(event('workers_list', {})).permissionDecision, 'deny')
    assert.equal(run(event('set_active_account', { activeAccountId: DEV })), null)
    assert.equal(run(event('workers_list', {})), null)
  })

  it('denies unparseable stdin and an unreadable config', () => {
    assert.match(run('{not json').permissionDecisionReason, /internal error/)
    const bad = mkdtempSync(join(tmpdir(), 'cf-mcp-guard-bad-'))
    writeFileSync(join(bad, 'platform.config.json'), '{')
    writeFileSync(join(bad, 'fleet.config.json'), JSON.stringify({ packs: ['cloudflare'] }))
    assert.equal(run(event('workers_list', { account_id: DEV }), { CLAUDE_PROJECT_DIR: bad }).permissionDecision, 'deny')
  })

  it('fleet.config.json alone names the accounts (no platform.config.json)', () => {
    const only = mkdtempSync(join(tmpdir(), 'cf-mcp-guard-fleet-'))
    writeFileSync(join(only, 'fleet.config.json'), JSON.stringify({ packs: ['cloudflare'], dev: { cloudflareAccountIds: [DEV] }, prod: { cloudflareAccountIds: [PROD] } }))
    assert.equal(run(event('workers_list', { account_id: DEV }), { CLAUDE_PROJECT_DIR: only }), null)
    assert.equal(run(event('workers_list', { account_id: PROD }), { CLAUDE_PROJECT_DIR: only }).permissionDecision, 'deny')
  })

  it('off unless the cloudflare pack is on', () => {
    const off = mkdtempSync(join(tmpdir(), 'cf-mcp-guard-off-'))
    writeFileSync(join(off, 'fleet.config.json'), JSON.stringify({ packs: ['doppler'] }))
    assert.equal(run(event('workers_list', { account_id: PROD }), { CLAUDE_PROJECT_DIR: off }), null)
  })
})

describe('shortName on Antigravity names (#196)', () => {
  it('takes a known tool off the end of mcp__<server>_<tool>', () => {
    assert.equal(shortName('mcp__cloudflare-observability__workers_list'), 'workers_list')
    assert.equal(shortName('mcp__cloudflare-observability_workers_list'), 'workers_list')
    assert.equal(shortName('mcp__cloudflare-docs_search_cloudflare_documentation'), 'search_cloudflare_documentation')
    assert.equal(shortName('mcp__cloudflare-api_execute'), 'mcp__cloudflare-api_execute')
  })
})
