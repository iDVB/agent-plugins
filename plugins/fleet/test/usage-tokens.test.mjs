import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import { accountView, loadConfig, readJson, tokensFile, writeJson, writeSession } from '../usage/lib.mjs'
import { CLAIM_MS, TOKENS_TTL_MS, dayStartOf, maybeRefresh, refresh, scan, scanFile, tokensCacheFile, tokensLockFile, transcriptFiles } from '../usage/tokens.mjs'
import { HOUR, MIN, USAGE_DIR, call, sandbox, settle } from './usage-fixtures.mjs'

const DAY = 24 * HOUR

/** One account, or two with their config written, and a `count` that scans like a refresh does. */
function machine(names = ['']) {
  const box = sandbox()
  const accounts = names.map((name) => box.account(name))
  box.writeConfig({ accounts: accounts.map((a, i) => ({ id: names[i] || 'personal', configDir: a.dir })) })
  const count = (account, { cache = null, now = Date.now() } = {}) =>
    scan({ configDir: account.dir, key: account.key, config: loadConfig(box.env), state: box.state, cache, now })
  return { box, accounts, count }
}

describe('usage token counts', () => {
  it('counts each API call once, however many records and files repeat it', () => {
    const { box, accounts: [me], count } = machine()
    const now = Date.now()
    // one call written as three content-block records, and copied into a resumed session's file
    box.transcript(me, '/code/a', 'sess-1', [call('req_1', now, 1000), call('req_1', now, 1000), call('req_1', now, 1000), call('req_2', now, 500)])
    box.transcript(me, '/code/a', 'sess-2', [call('req_1', now, 1000), call('req_3', now, 250)])
    // records that are not calls, and a record with no request id (counted as its own call)
    box.transcript(me, '/code/b', 'sess-3', [{ type: 'user', message: { content: 'about "usage"' } }, { ...call(undefined, now, 100) }, { type: 'assistant', timestamp: 'never', message: { usage: {} } }])
    const { totals } = count(me, { now })
    assert.deepEqual([totals.week, totals.day, totals.calls, totals.sessions, totals.skipped, totals.shared], [1850, 1850, 4, 3, 0, false])
  })

  it('splits today from the trailing week, and leaves out what is older', () => {
    const { box, accounts: [me], count } = machine()
    const now = Date.now()
    const today = dayStartOf(now)
    box.transcript(me, '/code/a', 'sess-1', [call('req_today', now, 1000), call('req_yesterday', today - HOUR, 2000), call('req_week', now - 6 * DAY, 4000), call('req_old', now - 8 * DAY, 8000)])
    const stale = box.transcript(me, '/code/a', 'sess-old', [call('req_recent_in_old_file', now, 16_000)])
    utimesSync(stale, (now - 8 * DAY) / 1000, (now - 8 * DAY) / 1000)
    const { totals, cache } = count(me, { now })
    assert.deepEqual([totals.day, totals.week], [1000, 7000])
    assert.equal(totals.dayStart, today)
    // calls that fell out of the week are not kept in the cache either
    assert.equal(Object.values(cache.files).flatMap((f) => f.calls).length, 3)
  })

  it('counts subagent transcripts with the session that started them', () => {
    const { box, accounts: [me], count } = machine()
    const now = Date.now()
    box.transcript(me, '/code/a', 'sess-1', [call('req_1', now, 1000)])
    box.transcript(me, '/code/a', 'sess-1', [call('req_sub', now, 700), call('req_1', now, 1000)], { sub: 'abc' })
    assert.deepEqual(transcriptFiles(join(me.dir, 'projects'), now - DAY).map((f) => f.session), ['sess-1', 'sess-1'])
    const { totals } = count(me, { now })
    assert.deepEqual([totals.week, totals.calls, totals.sessions], [1700, 2, 1])
  })

  it('reads only what was appended since the last scan, and waits for a half-written line', () => {
    const { box, accounts: [me], count } = machine()
    const now = Date.now()
    const file = box.transcript(me, '/code/a', 'sess-1', [call('req_1', now, 1000)])
    const first = count(me, { now })
    assert.equal(first.dirty, true)
    const firstOffset = first.cache.files[file].offset
    assert.equal(firstOffset, statSync(file).size)

    const same = count(me, { cache: first.cache, now })
    assert.equal(same.dirty, false)
    assert.deepEqual(same.cache, first.cache)

    const half = JSON.stringify(call('req_2', now, 500))
    appendFileSync(file, half.slice(0, 40))
    const partial = count(me, { cache: first.cache, now })
    assert.equal(partial.totals.week, 1000)
    assert.equal(partial.cache.files[file].offset, firstOffset)
    appendFileSync(file, half.slice(40) + '\n')
    const whole = count(me, { cache: partial.cache, now })
    assert.deepEqual([whole.totals.week, whole.totals.calls], [1500, 2])
    // the first line was not read again: from the old offset there is one record only
    assert.equal(scanFile(file, firstOffset, statSync(file).size).calls.length, 1)

    // a file that got shorter is not an append: start over
    writeFileSync(file, JSON.stringify(call('req_9', now, 300)) + '\n')
    assert.equal(count(me, { cache: whole.cache, now }).totals.week, 300)
  })

  it('reads lines longer than its read buffer', () => {
    const { box, accounts: [me], count } = machine()
    const now = Date.now()
    const big = { type: 'user', pad: 'x'.repeat(2_500_000) }
    box.transcript(me, '/code/a', 'sess-1', [call('req_1', now, 1000), big, { ...call('req_2', now, 500), pad: 'y'.repeat(1_200_000) }, call('req_3', now, 250)])
    assert.deepEqual([count(me, { now }).totals.week, count(me, { now }).totals.calls], [1750, 3])
  })

  it('in a projects folder two accounts share, counts only the sessions recorded under this account', () => {
    const { box, accounts: [team, ent], count } = machine(['team', 'ent'])
    const now = Date.now()
    box.transcript(team, '/code/a', 'sess-team', [call('req_t', now, 4000)])
    box.transcript(team, '/code/a', 'sess-ent', [call('req_e', now, 700)])
    box.transcript(team, '/code/a', 'sess-ent', [call('req_e_sub', now, 50)], { sub: 'abc' })
    box.transcript(team, '/code/a', 'sess-before-setup', [call('req_x', now, 90_000)])
    rmSync(join(ent.dir, 'projects'), { recursive: true, force: true })
    symlinkSync(join(team.dir, 'projects'), join(ent.dir, 'projects'))
    writeSession({ state: box.state, id: 'sess-team', key: team.key, configDir: team.dir, now })
    writeSession({ state: box.state, id: 'sess-ent', key: ent.key, configDir: ent.dir, now })

    const mine = count(ent, { now }).totals
    assert.deepEqual([mine.week, mine.calls, mine.sessions, mine.skipped, mine.shared], [750, 2, 1, 2, true])
    const theirs = count(team, { now }).totals
    assert.deepEqual([theirs.week, theirs.sessions, theirs.skipped, theirs.shared], [4000, 1, 2, true])
  })

  it("refresh writes this account's counts under its own key and nothing else", () => {
    const { box, accounts: [team, ent] } = machine(['team', 'ent'])
    const now = Date.now()
    box.transcript(team, '/code/a', 'sess-team', [call('req_t', now, 4000)])
    box.transcript(ent, '/code/a', 'sess-ent', [call('req_e', now, 700)])
    const totals = refresh({ env: { ...box.env, CLAUDE_CONFIG_DIR: ent.dir }, now })
    assert.equal(totals.week, 700)
    assert.deepEqual(readdirSync(join(box.state, 'acct')).sort(), [`${ent.key}.tokens-cache.json`, `${ent.key}.tokens.json`])
    const saved = readJson(tokensFile(box.state, ent.key))
    assert.deepEqual([saved.v, saved.day, saved.week, saved.at], [1, 700, 700, now])
    assert.deepEqual(accountView(box.state, ent.key, now).tokens, { day: 700, week: 700 })
    assert.equal(accountView(box.state, team.key, now).tokens, null)
  })

  it('"today" starts over at midnight, and week-old counts are not shown', () => {
    const { box, accounts: [me] } = machine()
    const now = Date.now()
    writeJson(tokensFile(box.state, me.key), { v: 1, day: 700, week: 9000, dayStart: dayStartOf(now), at: now })
    assert.deepEqual(accountView(box.state, me.key, now + MIN).tokens, { day: 700, week: 9000 })
    assert.deepEqual(accountView(box.state, me.key, dayStartOf(now) + DAY + HOUR).tokens, { day: 0, week: 9000 })
    assert.equal(accountView(box.state, me.key, now + 8 * DAY).tokens, null)
  })

  it('starts one detached scan when the counts are old, and none while they are fresh or one is running', async () => {
    const { box, accounts: [me] } = machine()
    const now = Date.now()
    box.transcript(me, '/code/a', 'sess-1', [call('req_1', now, 1000)])
    const env = { ...box.env, CLAUDE_CONFIG_DIR: me.dir }
    const args = { env, state: box.state, key: me.key }
    assert.equal(maybeRefresh({ ...args, now }), true)
    assert.equal(maybeRefresh({ ...args, now }), false, 'a scan is already claimed')
    await settle(box)
    assert.equal(readJson(tokensFile(box.state, me.key)).week, 1000)
    assert.equal(existsSync(tokensLockFile(box.state, me.key)), false)
    assert.equal(maybeRefresh({ ...args, now: Date.now() }), false, 'the counts are fresh')
    assert.equal(maybeRefresh({ ...args, now: Date.now() + TOKENS_TTL_MS + 1000 }), true)
    await settle(box)

    // a scan that died leaves its claim behind: it blocks for a while, then is replaced
    const later = Date.now() + TOKENS_TTL_MS + 1000
    writeFileSync(tokensLockFile(box.state, me.key), '0')
    utimesSync(tokensLockFile(box.state, me.key), (later - 1000) / 1000, (later - 1000) / 1000)
    assert.equal(maybeRefresh({ ...args, now: later }), false)
    assert.equal(maybeRefresh({ ...args, now: later + CLAIM_MS }), true)
    await settle(box)
  })

  it('prints the counts as JSON when run by hand, without touching the saved counts', () => {
    const { box, accounts: [me] } = machine()
    box.transcript(me, '/code/a', 'sess-1', [call('req_1', Date.now(), 1000)])
    const res = spawnSync(process.execPath, [join(USAGE_DIR, 'tokens.mjs')], { encoding: 'utf8', env: { ...box.pinned, CLAUDE_CONFIG_DIR: me.dir } })
    assert.equal(res.status, 0)
    assert.equal(JSON.parse(res.stdout).week, 1000)
    assert.equal(existsSync(tokensFile(box.state, me.key)), false)
    assert.equal(readFileSync(tokensCacheFile(box.state, me.key), 'utf8').includes('req_1'), true)
  })
})
