import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import {
  NO_RESET_MAX_AGE_MS,
  SESSION_MAX_AGE_MS,
  TOUCH_MS,
  accountKey,
  accountView,
  acctFile,
  allAccountsLine,
  candOf,
  findProgram,
  fmtPct,
  fmtTokens,
  formatCompact,
  formatFocused,
  labelFromDir,
  lastUsedAccount,
  loadConfig,
  matchRule,
  mergeLimits,
  normalizeConfig,
  pickWindow,
  pruneSessions,
  publishLimits,
  readJson,
  readSession,
  resetMsOf,
  resolveAccount,
  sessionByPane,
  sessionFile,
  tildify,
  tokensFile,
  writeJson,
  writeSession,
} from '../usage/lib.mjs'
import { HOUR, MIN, NOW, sandbox, win } from './usage-fixtures.mjs'

const cand = (pct, inMs, at = NOW) => ({ pct, reset: inMs === null ? null : NOW + inMs, at })

describe('usage: limits merge rule', () => {
  it('reads reset times in seconds, milliseconds and ISO', () => {
    assert.equal(resetMsOf(1_800_000_000), 1_800_000_000_000)
    assert.equal(resetMsOf(1_800_000_000_000), 1_800_000_000_000)
    assert.equal(resetMsOf('2026-03-01T12:00:00Z'), NOW)
    assert.equal(resetMsOf(null), null)
    assert.equal(resetMsOf('soon'), null)
  })

  it('drops a window whose reset has passed, whatever it says', () => {
    assert.equal(pickWindow([cand(99, -MIN)], NOW), null)
    assert.equal(pickWindow([cand(99, -MIN), cand(3, 4 * HOUR)], NOW).pct, 3)
  })

  it('takes the window with the latest reset', () => {
    assert.equal(pickWindow([cand(80, HOUR), cand(5, 5 * HOUR)], NOW).pct, 5)
    assert.equal(pickWindow([cand(5, 5 * HOUR), cand(80, HOUR)], NOW).pct, 5)
  })

  it('takes the highest percentage inside one window', () => {
    assert.equal(pickWindow([cand(40, HOUR), cand(55, HOUR + 30_000)], NOW).pct, 55)
    assert.equal(pickWindow([cand(55, HOUR), cand(40, HOUR + 30_000)], NOW).pct, 55)
  })

  it('counts a reading with no reset time only while fresh, and below one that has a reset', () => {
    assert.equal(pickWindow([cand(10, null, NOW - MIN)], NOW).pct, 10)
    assert.equal(pickWindow([cand(10, null, NOW - NO_RESET_MAX_AGE_MS - 1)], NOW), null)
    assert.equal(pickWindow([cand(10, null), cand(2, HOUR)], NOW).pct, 2)
    assert.equal(pickWindow([cand(10, null, NOW - 2 * MIN), cand(20, null, NOW - MIN)], NOW).pct, 20)
  })

  it('ignores nodes that are not windows', () => {
    for (const node of [null, 'x', {}, { used_percentage: null }, { used_percentage: 'n/a' }, { used_percentage: true }]) assert.equal(candOf(node, NOW), null)
    assert.deepEqual(candOf({ used_percentage: '12', resets_at: 1_800_000_000 }, NOW), { pct: 12, reset: 1_800_000_000_000, at: NOW })
  })

  it("an idle pane's old numbers never replace a busy pane's (no last writer wins)", () => {
    const busy = mergeLimits(undefined, { five_hour: win(60, 2 * HOUR), seven_day: win(30, 90 * HOUR) }, NOW, NOW)
    assert.equal(busy.changed, true)
    // the idle pane last heard from the API three hours ago: same weekly window, an earlier 5h window
    const idle = mergeLimits(busy.limits, { five_hour: win(95, -HOUR), seven_day: win(22, 90 * HOUR) }, NOW - 3 * HOUR, NOW + MIN)
    assert.equal(idle.changed, false)
    assert.deepEqual(idle.limits, busy.limits)
  })

  it('moves to a new window, and to a higher reading in the same one', () => {
    const first = mergeLimits(undefined, { five_hour: win(95, 10 * MIN) }, NOW, NOW)
    const higher = mergeLimits(first.limits, { five_hour: win(97, 10 * MIN) }, NOW + MIN, NOW + MIN)
    assert.equal(higher.changed, true)
    assert.equal(higher.limits.five_hour.used_percentage, 97)
    const next = mergeLimits(higher.limits, { five_hour: win(1, 5 * HOUR) }, NOW + 20 * MIN, NOW + 20 * MIN)
    assert.equal(next.changed, true)
    assert.equal(next.limits.five_hour.used_percentage, 1)
  })

  it('removes a stored window once it is over', () => {
    const first = mergeLimits(undefined, { five_hour: win(95, 10 * MIN), seven_day: win(8, 50 * HOUR) }, NOW, NOW)
    const later = mergeLimits(first.limits, undefined, NOW + HOUR, NOW + HOUR)
    assert.equal(later.changed, true)
    assert.deepEqual(Object.keys(later.limits), ['seven_day'])
  })

  it('keeps an unchanged reading as it is, and moves its time forward only now and then', () => {
    const first = mergeLimits(undefined, { five_hour: win(40, HOUR) }, NOW, NOW)
    const soon = mergeLimits(first.limits, { five_hour: win(40, HOUR) }, NOW + MIN, NOW + MIN)
    assert.equal(soon.changed, false)
    assert.deepEqual(soon.limits, first.limits)
    const later = mergeLimits(first.limits, { five_hour: win(40, HOUR) }, NOW + TOUCH_MS, NOW + TOUCH_MS)
    assert.equal(later.changed, true)
    assert.equal(later.limits.five_hour.at, NOW + TOUCH_MS)
  })
})

describe('usage: account state', () => {
  it('keys an account by its config dir, the same however the dir is spelled', () => {
    const box = sandbox()
    const work = box.account('work')
    assert.match(work.key, /^[0-9a-f]{8}$/)
    assert.equal(accountKey('~/.claude-work', box.home), work.key)
    assert.equal(accountKey(work.dir + '/', box.home), work.key)
    assert.notEqual(accountKey('~/.claude', box.home), work.key)
    assert.equal(tildify(work.dir, box.home), '~/.claude-work')
  })

  it('writes the account file only when something changed', () => {
    const box = sandbox()
    const { dir, key } = box.account('work')
    const file = acctFile(box.state, key)
    const args = { state: box.state, key, configDir: dir, rateLimits: { five_hour: win(40, HOUR), seven_day: win(9, 80 * HOUR) } }
    assert.equal(publishLimits({ ...args, at: NOW, now: NOW }), true)
    const before = readFileSync(file, 'utf8')
    utimesSync(file, 1, 1)
    assert.equal(publishLimits({ ...args, at: NOW + MIN, now: NOW + MIN }), false)
    assert.equal(readFileSync(file, 'utf8'), before)
    assert.equal(statSync(file).mtimeMs, 1000)
    // an older reading from an idle pane changes nothing either
    assert.equal(publishLimits({ ...args, rateLimits: { five_hour: win(12, HOUR) }, at: NOW - HOUR, now: NOW + MIN }), false)
    assert.equal(publishLimits({ ...args, rateLimits: { five_hour: win(41, HOUR) }, at: NOW + MIN, now: NOW + MIN }), true)
    assert.equal(readJson(file).limits.five_hour.used_percentage, 41)
    assert.equal(readJson(file).limits.seven_day.used_percentage, 9)
  })

  it('writes nothing for an account that has no reading', () => {
    const box = sandbox()
    const { dir, key } = box.account('ent')
    assert.equal(publishLimits({ state: box.state, key, configDir: dir, rateLimits: undefined, now: NOW }), false)
    assert.equal(publishLimits({ state: box.state, key, configDir: dir, rateLimits: { five_hour: win(50, -MIN) }, now: NOW }), false)
    assert.equal(existsSync(acctFile(box.state, key)), false)
  })

  it("keeps fields another writer added to the account file", () => {
    const box = sandbox()
    const { dir, key } = box.account('')
    writeJson(acctFile(box.state, key), { v: 1, extra: { cap: 12 }, limits: {} })
    publishLimits({ state: box.state, key, configDir: dir, rateLimits: { five_hour: win(5, HOUR) }, now: NOW })
    assert.deepEqual(readJson(acctFile(box.state, key)).extra, { cap: 12 })
  })

  it("shows an account's own numbers only: no state means nothing, never a neighbour's", () => {
    const box = sandbox()
    const a = box.account('')
    const b = box.account('work')
    publishLimits({ state: box.state, key: a.key, configDir: a.dir, rateLimits: { five_hour: win(71, HOUR), seven_day: win(33, 40 * HOUR) }, now: NOW })
    writeJson(tokensFile(box.state, a.key), { v: 1, day: 5e6, week: 9e7, at: NOW })
    assert.deepEqual(accountView(box.state, b.key, NOW), { five: null, week: null, fable: null, tokens: null })
    assert.equal(formatFocused('W', accountView(box.state, b.key, NOW)), 'W 5h -- · wk --')
    assert.deepEqual(readdirSync(join(box.state, 'acct')).sort(), [`${a.key}.json`, `${a.key}.tokens.json`])
  })

  it('marks a reading nobody has confirmed lately, and drops one whose window is over', () => {
    const box = sandbox()
    const { dir, key } = box.account('')
    publishLimits({ state: box.state, key, configDir: dir, rateLimits: { five_hour: win(71, HOUR), seven_day: win(33, 40 * HOUR) }, at: NOW, now: NOW })
    const stale = 30 * MIN
    assert.equal(formatFocused('P', accountView(box.state, key, NOW + 10 * MIN, stale), NOW + 10 * MIN), 'P 5h 71% (50m) · wk 33% (1d15h)')
    assert.equal(formatFocused('P', accountView(box.state, key, NOW + 45 * MIN, stale), NOW + 45 * MIN), 'P 5h ~71% (15m) · wk ~33% (1d15h)')
    assert.equal(formatFocused('P', accountView(box.state, key, NOW + 2 * HOUR, stale), NOW + 2 * HOUR), 'P 5h -- · wk ~33% (1d14h)')
  })
})

describe('usage: config', () => {
  it('falls back to one unlabelled default account when there is no file', () => {
    const box = sandbox()
    const config = loadConfig(box.env)
    assert.equal(config.configured, false)
    assert.deepEqual(config.accounts.map((a) => [a.id, a.label, a.configDir]), [['default', '', join(box.home, '.claude')]])
    assert.deepEqual(config.footer, { show: 'focused', staleAfterMinutes: 30 })
  })

  it('normalises accounts, drops bad entries and bad rules, and picks a default', () => {
    const box = sandbox()
    const config = normalizeConfig(
      {
        accounts: [
          { id: 'personal', label: 'P', configDir: '~/.claude' },
          { id: 'work', label: 'W', configDir: '~/.claude-work', group: 'work', type: 'team' },
          { id: 'again', configDir: '~/.claude-work/' },
          { id: 'broken' },
          { configDir: '~/.claude-ent' },
        ],
        default: 'nobody',
        rules: [{ match: '~/code/acme*', account: 'work' }, { match: '~/x', account: 'nobody' }, { account: 'work' }],
        footer: { show: 'all', staleAfterMinutes: -3 },
      },
      box.home,
    )
    assert.deepEqual(config.accounts.map((a) => [a.id, a.label]), [['personal', 'P'], ['work', 'W'], ['.claude-ent', 'ent']])
    assert.equal(config.accounts[1].key, accountKey('~/.claude-work', box.home))
    assert.equal(config.default, 'personal')
    assert.deepEqual(config.rules, [{ match: '~/code/acme*', account: 'work' }])
    assert.deepEqual(config.footer, { show: 'all', staleAfterMinutes: 30 })
  })

  it('suggests a label from a config dir name', () => {
    assert.equal(labelFromDir('/x/.claude'), '')
    assert.equal(labelFromDir('/x/.claude-work'), 'work')
    assert.equal(labelFromDir('/x/elsewhere'), 'elsewhere')
  })
})

describe('usage: sessions', () => {
  it('records a session once, then only when it changes or goes unseen a while', () => {
    const box = sandbox()
    const { dir, key } = box.account('work')
    const base = { state: box.state, id: 'abc-123', key, configDir: dir, pane: 'w1:p1', cwd: '/code/app' }
    assert.equal(writeSession({ ...base, now: NOW }), true)
    assert.equal(writeSession({ ...base, now: NOW + MIN }), false)
    assert.equal(writeSession({ ...base, pane: 'w2:p9', now: NOW + MIN }), true)
    assert.equal(writeSession({ ...base, pane: 'w2:p9', now: NOW + MIN + TOUCH_MS }), true)
    assert.deepEqual(readSession(box.state, 'abc-123'), { v: 1, key, configDir: dir, pane: 'w2:p9', cwd: '/code/app', at: NOW + MIN + TOUCH_MS })
    assert.equal(sessionByPane(box.state, 'w2:p9').id, 'abc-123')
    assert.equal(sessionByPane(box.state, 'w1:p1'), null)
  })

  it('refuses a session id that is not a plain name (no path tricks)', () => {
    const box = sandbox()
    const { dir, key } = box.account('')
    for (const id of ['../x', 'a/b', '', undefined, '.hidden', 'x'.repeat(200)]) {
      assert.equal(writeSession({ state: box.state, id, key, configDir: dir, now: NOW }), false)
      assert.equal(readSession(box.state, id), null)
    }
    assert.equal(existsSync(join(box.state, 'session')), false)
  })

  it('prunes records nobody has touched in a week', () => {
    const box = sandbox()
    const { dir, key } = box.account('')
    writeSession({ state: box.state, id: 'old', key, configDir: dir, now: Date.now() })
    writeSession({ state: box.state, id: 'new', key, configDir: dir, now: Date.now() })
    const longAgo = (Date.now() - SESSION_MAX_AGE_MS - HOUR) / 1000
    utimesSync(sessionFile(box.state, 'old'), longAgo, longAgo)
    assert.equal(pruneSessions(box.state), 1)
    assert.deepEqual(readdirSync(join(box.state, 'session')), ['new.json'])
  })
})

describe('usage: focused pane → account', () => {
  function machine() {
    const box = sandbox()
    const personal = box.account('')
    const work = box.account('work')
    const ent = box.account('ent')
    const config = normalizeConfig(
      {
        accounts: [
          { id: 'personal', label: 'P', configDir: personal.dir },
          { id: 'work', label: 'W', configDir: work.dir, group: 'work' },
          { id: 'ent', label: 'WE', configDir: ent.dir, group: 'work' },
        ],
        default: 'personal',
        rules: [{ match: '~/code/acme*', account: 'ent' }],
      },
      box.home,
    )
    const resolve = (pane) => {
      const { account, via } = resolveAccount({ pane, config, state: box.state, home: box.home })
      return [account.id, via]
    }
    return { box, personal, work, ent, config, resolve }
  }

  it('uses the record of the session in the pane, before anything else', () => {
    const { box, personal, work, resolve } = machine()
    const cwd = join(box.home, 'code', 'acme-api')
    box.usedIn(personal, cwd, NOW)
    writeSession({ state: box.state, id: 'sess-1', key: work.key, configDir: work.dir, pane: 'w1:p1', cwd, now: NOW })
    assert.deepEqual(resolve({ pane_id: 'w1:p1', cwd, agent: 'claude', agent_session: { value: 'sess-1' } }), ['work', 'session'])
    // the pane moved to another workspace: its id changed, the session id did not
    assert.deepEqual(resolve({ pane_id: 'w7:p3', cwd, agent: 'claude', agent_session: { value: 'sess-1' } }), ['work', 'session'])
  })

  it('falls back to the pane id when Herdr knows no session, for a Claude pane only', () => {
    const { box, work, resolve } = machine()
    const cwd = join(box.home, 'elsewhere')
    writeSession({ state: box.state, id: 'sess-1', key: work.key, configDir: work.dir, pane: 'w1:p1', cwd, now: NOW })
    assert.deepEqual(resolve({ pane_id: 'w1:p1', cwd, agent: 'claude' }), ['work', 'pane'])
    assert.deepEqual(resolve({ pane_id: 'w1:p1', cwd, agent: 'claude', agent_session: { value: 'unknown' } }), ['work', 'pane'])
    assert.deepEqual(resolve({ pane_id: 'w1:p1', cwd }), ['personal', 'default'])
  })

  it('guesses a pane without a session: rule, then the account last used in the folder, then the default', () => {
    const { box, personal, work, resolve } = machine()
    const acme = join(box.home, 'code', 'acme-api', 'src')
    const other = join(box.home, 'code', 'other')
    box.usedIn(work, acme, NOW)
    box.usedIn(personal, other, NOW - HOUR)
    box.usedIn(work, other, NOW)
    assert.deepEqual(resolve({ pane_id: 'p', cwd: acme }), ['ent', 'rule'])
    assert.deepEqual(resolve({ pane_id: 'p', cwd: other }), ['work', 'folder'])
    assert.deepEqual(resolve({ pane_id: 'p', cwd: join(box.home, 'never-used') }), ['personal', 'default'])
    assert.deepEqual(resolve(null), ['personal', 'default'])
    // the process in the foreground decides, not the shell's start folder
    assert.deepEqual(resolve({ pane_id: 'p', cwd: join(box.home, 'never-used'), foreground_cwd: other }), ['work', 'folder'])
  })

  it('shows a session under a config dir that is not in the config, labelled from the dir', () => {
    const { box, resolve, config } = machine()
    const extra = box.account('lab')
    writeSession({ state: box.state, id: 'sess-9', key: extra.key, configDir: extra.dir, pane: 'p', now: NOW })
    assert.deepEqual(resolve({ pane_id: 'p', agent_session: { value: 'sess-9' } }), ['.claude-lab', 'session'])
    const { account } = resolveAccount({ pane: { agent_session: { value: 'sess-9' } }, config, state: box.state, home: box.home })
    assert.equal(account.label, 'lab')
    assert.equal(account.key, extra.key)
  })

  it('follows the newest use of a folder, and walks up to a parent folder but not to the home dir', () => {
    const { box, personal, work, config } = machine()
    const repo = join(box.home, 'code', 'repo')
    box.usedIn(personal, repo, NOW - 2 * HOUR)
    box.usedIn(work, repo, NOW - HOUR)
    assert.equal(lastUsedAccount(config.accounts, repo, box.home).id, 'work')
    box.usedIn(personal, repo, NOW)
    assert.equal(lastUsedAccount(config.accounts, repo, box.home).id, 'personal')
    assert.equal(lastUsedAccount(config.accounts, join(repo, 'packages', 'deep'), box.home).id, 'personal')
    box.usedIn(work, box.home, NOW)
    assert.equal(lastUsedAccount(config.accounts, join(box.home, 'unrelated', 'x'), box.home), null)
    assert.equal(lastUsedAccount(config.accounts, box.home, box.home).id, 'work')
  })

  it('tells two accounts that share one projects folder apart by the sessions recorded there', () => {
    const { box, work, ent, config } = machine()
    const repo = join(box.home, 'code', 'repo')
    box.usedIn(work, repo, NOW)
    rmSync(join(ent.dir, 'projects'), { recursive: true, force: true })
    symlinkSync(join(work.dir, 'projects'), join(ent.dir, 'projects'))
    // nothing recorded: the first account listed
    assert.equal(lastUsedAccount(config.accounts, repo, box.home, box.state).id, 'work')
    writeSession({ state: box.state, id: 's-work', key: work.key, configDir: work.dir, cwd: repo, now: NOW - HOUR })
    writeSession({ state: box.state, id: 's-ent', key: ent.key, configDir: ent.dir, cwd: repo, now: NOW })
    assert.equal(lastUsedAccount(config.accounts, repo, box.home, box.state).id, 'ent')
    writeSession({ state: box.state, id: 's-work', key: work.key, configDir: work.dir, cwd: repo, now: NOW + HOUR })
    assert.equal(lastUsedAccount(config.accounts, repo, box.home, box.state).id, 'work')
    assert.deepEqual(resolveAccount({ pane: { cwd: repo }, config, state: box.state, home: box.home }).via, 'folder')
  })

  it('matches rule globs against the folder and its parents', () => {
    const { box, config } = machine()
    const rules = (list) => ({ ...config, rules: list })
    const at = (rule, cwd) => matchRule(rules([{ match: rule, account: 'work' }]), cwd, box.home)?.id ?? null
    assert.equal(at('~/code/acme*', join(box.home, 'code', 'acme-web', 'src')), 'work')
    assert.equal(at('~/code/acme*', join(box.home, 'code', 'other')), null)
    assert.equal(at('~/code/', join(box.home, 'code', 'x', 'y')), 'work')
    assert.equal(at('~/code/*/infra', join(box.home, 'code', 'x', 'infra', 'stacks')), 'work')
    assert.equal(at('~/code/*/infra', join(box.home, 'code', 'x', 'y', 'infra')), null)
    assert.equal(at('~/**/infra', join(box.home, 'code', 'x', 'y', 'infra')), 'work')
    assert.equal(at('/srv/a.b', '/srv/aXb'), null)
  })
})

describe('usage: formatting and lookup', () => {
  it('formats percentages and token counts', () => {
    assert.equal(fmtPct({ pct: 26.6 }), '27%')
    assert.equal(fmtPct({ pct: 26.6, stale: true }), '~27%')
    assert.equal(fmtPct(null), '--')
    assert.deepEqual([0, 999, 1500, 15_400_000, 2_930_000_000, 12_300_000_000, NaN].map(fmtTokens), ['0', '999', '2k', '15M', '2.93B', '12.3B', '0'])
  })

  it('spells out one account, and packs several', () => {
    const five = { pct: 27 }
    const week = { pct: 14 }
    const tokens = { day: 15e6, week: 293e6 }
    assert.equal(formatFocused('P', { five, week, tokens: null }), 'P 5h 27% · wk 14%')
    assert.equal(formatFocused('', { five, week: null, tokens }), '5h 27% · wk --')
    assert.equal(formatFocused('WE', { five: null, week: null, tokens }), 'WE day 15M · wk 293M')
    assert.equal(formatCompact('P', { five, week, tokens: null }), 'P 27%·14%')
    assert.equal(formatCompact('WE', { five: null, week: null, tokens }), 'WE day 15M')
    assert.equal(formatCompact('X', { five: null, week: null, fable: null, tokens: null }), 'X --')
  })

  it('lists every configured account on one line', () => {
    const box = sandbox()
    const p = box.account('')
    const w = box.account('work')
    const e = box.account('ent')
    const config = normalizeConfig({ accounts: [{ id: 'personal', label: 'P', configDir: p.dir }, { id: 'work', label: 'W', configDir: w.dir }, { id: 'ent', label: '', configDir: e.dir }] }, box.home)
    publishLimits({ state: box.state, key: p.key, configDir: p.dir, rateLimits: { five_hour: win(4, HOUR), seven_day: win(7, 30 * HOUR) }, now: NOW })
    writeJson(tokensFile(box.state, w.key), { v: 1, day: 21e6, week: 80e6, at: NOW })
    assert.equal(allAccountsLine(config, { state: box.state, now: NOW, staleMs: 30 * MIN }), 'P 4%·7%  W day 21M  ent --')
  })

  it('finds a program without a PATH', () => {
    const box = sandbox()
    const bin = join(box.home, '.local', 'bin')
    mkdirSync(bin, { recursive: true })
    writeFileSync(join(bin, 'fleet-test-tool'), '#!/bin/sh\n', { mode: 0o755 })
    writeFileSync(join(bin, 'fleet-test-data'), 'not a program', { mode: 0o644 })
    assert.equal(findProgram('fleet-test-tool', { HOME: box.home }), join(bin, 'fleet-test-tool'))
    assert.equal(findProgram('fleet-test-data', { HOME: box.home }), null)
    assert.match(findProgram('sh', {}), /^\/(usr\/)?bin\/sh$/)
  })
})
