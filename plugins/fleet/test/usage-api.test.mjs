import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import { apiEnabled, apiFile, due, fableOf, keychainServices, maybeRefresh, readToken, refresh } from '../usage/api.mjs'
import { accountKey, accountView, formatFocused } from '../usage/lib.mjs'
import { gitState, sessionLine } from '../usage/collect.mjs'

const strip = (s) => s.replace(/\x1b\[[0-9;]*m/g, '')
const sandbox = () => {
  const root = mkdtempSync(join(tmpdir(), 'fleet-api-'))
  const home = join(root, 'home')
  const env = { HOME: home, XDG_STATE_HOME: join(root, 'state'), XDG_CONFIG_HOME: join(root, 'config'), XDG_DATA_HOME: join(root, 'data') }
  return { root, home, env, state: join(root, 'state', 'fleet', 'usage') }
}
const body = (pct, resets = '2027-01-05T18:00:00Z', active = true) => ({ limits: [{ scope: { model: { display_name: 'Fable' } }, percent: pct, resets_at: resets, is_active: active }] })

describe('usage API reader (#815)', () => {
  it('is off unless the person opts an account in', () => {
    assert.equal(apiEnabled({ usageApi: false }, { id: 'personal' }), false)
    assert.equal(apiEnabled({ usageApi: ['personal'] }, { id: 'work' }), false)
    assert.equal(apiEnabled({ usageApi: ['personal'] }, { id: 'personal' }), true)
    assert.equal(apiEnabled({ usageApi: true }, { id: 'work' }), true)
  })

  it("reads only a config dir's own Keychain entry, and an expired token not at all", () => {
    assert.deepEqual(keychainServices('/h/.claude', '/h'), ['Claude Code-credentials', 'Claude Code'])
    assert.match(keychainServices('/h/.claude-2', '/h').join(), /^Claude Code-credentials-[0-9a-f]{8}$/)
    const asked = []
    const rec = (t, exp) => JSON.stringify({ claudeAiOauth: { accessToken: t, expiresAt: exp } })
    const noFile = () => { throw new Error('none') }
    assert.equal(readToken('/h/.claude-2', { home: '/h', platform: 'darwin', readFile: noFile, keychain: (s) => (asked.push(s), s === 'Claude Code' ? rec('tok', 0) : null), now: 5 }), null)
    assert.ok(asked[0].startsWith('Claude Code-credentials-'))
    assert.equal(readToken('/h/.claude', { home: '/h', platform: 'darwin', readFile: noFile, keychain: () => rec('tok', 10), now: 5 }), 'tok')
    assert.equal(readToken('/h/.claude', { home: '/h', platform: 'darwin', readFile: noFile, keychain: () => rec('tok', 4), now: 5 }), null)
    assert.equal(readToken('/h/.claude', { home: '/h', platform: 'linux', readFile: () => rec('file', 0), keychain: () => null }), 'file')
  })

  it('keeps only the Fable window, and backs off after a failure', async () => {
    const box = sandbox()
    const dir = join(box.home, '.claude')
    const key = accountKey(dir, box.home)
    let t = 1_000_000
    const now = () => t
    assert.equal(await refresh({ env: box.env, configDir: dir, now, token: () => 'tok', fetch: async () => ({ status: 200, data: body(42), retryAfterMs: null }) }), 200)
    const saved = JSON.parse(readFileSync(apiFile(box.state, key), 'utf8'))
    assert.deepEqual(saved.fable, { pct: 42, reset: '2027-01-05T18:00:00Z', active: true })
    assert.ok(!JSON.stringify(saved).includes('tok'))
    assert.equal(due(box.state, key, t + 60_000), false)
    t += 6 * 60_000
    assert.equal(due(box.state, key, t), true)
    assert.equal(await refresh({ env: box.env, configDir: dir, now, token: () => 'tok', fetch: async () => ({ status: 429, data: null, retryAfterMs: 20 * 60_000 }) }), 429)
    assert.equal(due(box.state, key, t + 10 * 60_000), false)
    assert.equal(due(box.state, key, t + 21 * 60_000), true)
    assert.equal(await refresh({ env: box.env, configDir: dir, now, token: () => null, fetch: async () => assert.fail('no token, no call') }), 'no-token')
  })

  it('starts one background refresh at a time', () => {
    const box = sandbox()
    const starts = []
    const start = (args) => (starts.push(args), true)
    assert.equal(maybeRefresh({ state: box.state, key: 'k', configDir: '/c', now: 1e12, start }), true)
    assert.equal(maybeRefresh({ state: box.state, key: 'k', configDir: '/c', now: 1e12, start }), false)
    assert.equal(starts.length, 1)
    assert.equal(starts[0].at(-1), '/c')
  })

  it('shows fable in the top bar; drops an unused cap and a finished window', () => {
    assert.deepEqual(fableOf(body(0, null, false)), { pct: 0, reset: null, active: false })
    assert.equal(fableOf({ limits: [] }), null)
    const box = sandbox()
    const key = 'k1'
    const NOW = Date.parse('2027-01-02T18:00:00Z')
    const put = (fable) => {
      mkdirSync(join(box.state, 'acct'), { recursive: true })
      writeFileSync(join(box.state, 'acct', `${key}.api.json`), JSON.stringify({ v: 1, at: NOW, fable }))
    }
    put({ pct: 100, reset: '2027-01-05T18:00:00Z', active: true })
    const view = { ...accountView(box.state, key, NOW), five: { pct: 14, reset: NOW + 3 * 3_600_000 }, week: { pct: 90, reset: null } }
    assert.equal(formatFocused('', view, NOW), '5h 14% (3h0m) · wk 90%! · fable 100%! (3d0h)')
    put({ pct: 0, reset: null, active: false })
    assert.equal(accountView(box.state, key, NOW).fable, null)
    put({ pct: 50, reset: '2027-01-01T00:00:00Z', active: true })
    assert.equal(accountView(box.state, key, NOW).fable, null)
    assert.ok(!existsSync(join(box.state, 'acct', `${key}.api-retry.json`)))
  })
})

describe("fleet's own status line (#815)", () => {
  const input = { model: { display_name: 'Opus 5.5' }, effort: { level: 'high' }, context_window: { used_percentage: 47 }, cwd: '/r' }
  const git = () => ({ branch: 'feat-x', changed: 2, untracked: 1 })

  it('shows branch, changes, model, effort and context, and no usage', () => {
    const out = strip(sessionLine(input, { account: { id: 'personal' }, defaultId: 'personal', git }))
    assert.equal(out, 'branch:feat-x | !2 ?1\nOpus 5.5 ·high | ctx:[█████░░░░░]47%\n')
    assert.doesNotMatch(out, /5h|wk|fable/)
  })

  it('names an account only when it is not the default', () => {
    assert.match(strip(sessionLine(input, { account: { id: 'work' }, defaultId: 'personal', git })), /^work \| Opus/m)
  })

  it('works outside a repo and without context numbers', () => {
    assert.equal(strip(sessionLine({ model: { display_name: 'M' } }, { git: () => null })), 'M\n')
  })

  it('reads branch and counts from one git status', () => {
    const g = gitState('/r', () => '## feat-x...origin/feat-x [ahead 1]\n M a\nA  b\n?? c\n')
    assert.deepEqual(g, { branch: 'feat-x', changed: 2, untracked: 1 })
    assert.equal(gitState('/r', () => { throw new Error('not a repo') }), null)
  })
})
