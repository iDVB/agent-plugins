import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync, readdirSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import { loadoutSegment, record, reportPane, versionSegment, withSegment, withTail } from '../usage/collect.mjs'
import { PANE_ACCOUNT_TTL_MS, acctFile, paneReports, readJson, readSession, seenFile, writeJson, writeSession } from '../usage/lib.mjs'
import { HOUR, MIN, USAGE_DIR, call, sandbox, settle } from './usage-fixtures.mjs'

/** The line without its reset times (`(4h8m)`), which move with the clock. */
const noLeft = (s) => s.replace(/ ?\(\d+[dhm](?:\d+[hm])?\)/g, "")

const COLLECT = join(USAGE_DIR, 'collect.mjs')

/** Run the collector as Claude Code runs a status line: JSON on stdin, the session's environment. */
function collect(box, account, input, extraEnv = {}) {
  const res = spawnSync(process.execPath, [COLLECT], {
    input: typeof input === 'string' ? input : JSON.stringify(input),
    encoding: 'utf8',
    env: { ...box.env, CLAUDE_CONFIG_DIR: account.dir, ...extraEnv },
  })
  return { out: res.stdout, err: res.stderr, code: res.status }
}

/** Windows as the status line gets them, relative to the real clock (the script reads it). */
const live = (pct, inMs) => ({ used_percentage: pct, resets_at: Math.round((Date.now() + inMs) / 1000) })

describe('usage collector', () => {
  it("records the session and its account's limits, under its own key only", () => {
    const box = sandbox()
    const personal = box.account('')
    const work = box.account('work')
    box.writeConfig({ accounts: [{ id: 'personal', label: 'P', configDir: personal.dir }, { id: 'work', label: 'W', configDir: work.dir }] })
    collect(box, personal, { session_id: 'sess-p', cwd: '/code/a', rate_limits: { five_hour: live(11, HOUR), seven_day: live(22, 50 * HOUR) } })
    const before = readFileSync(acctFile(box.state, personal.key), 'utf8')

    const res = collect(box, work, { session_id: 'sess-w', workspace: { current_dir: '/code/b' }, cwd: '/code', rate_limits: { five_hour: live(40, HOUR), seven_day: live(60, 50 * HOUR) } }, { HERDR_PANE_ID: 'w3:p4' })
    assert.equal(res.code, 0)
    assert.equal(noLeft(res.out), 'W 5h 40% · wk 60%')
    assert.deepEqual(readdirSync(join(box.state, 'acct')).sort(), [`${personal.key}.json`, `${work.key}.json`].sort())
    assert.equal(readFileSync(acctFile(box.state, personal.key), 'utf8'), before)
    const rec = readSession(box.state, 'sess-w')
    assert.deepEqual([rec.key, rec.configDir, rec.pane, rec.cwd], [work.key, work.dir, 'w3:p4', '/code/b'])
    assert.equal(readSession(box.state, 'sess-p').pane, null)
    assert.equal(readJson(acctFile(box.state, work.key)).limits.seven_day.used_percentage, 60)
  })

  it('a seat with no windows borrows no numbers: it gets its own token counts instead', async () => {
    const box = sandbox()
    const personal = box.account('')
    const ent = box.account('ent')
    box.writeConfig({ accounts: [{ id: 'personal', label: 'P', configDir: personal.dir }, { id: 'ent', label: 'WE', configDir: ent.dir }], default: 'personal' })
    box.transcript(personal, '/code/a', 'sess-p', [call('req_p', Date.now(), 9_000_000)])
    box.transcript(ent, '/code/a', 'sess-e', [call('req_1', Date.now(), 2_000_000), call('req_2', Date.now(), 3_400_000)])
    collect(box, personal, { session_id: 'sess-p', rate_limits: { five_hour: live(11, HOUR) } })
    const before = readFileSync(acctFile(box.state, personal.key), 'utf8')

    const res = collect(box, ent, { session_id: 'sess-e', cwd: '/code/a' })
    // the count runs in the background: this paint shows no numbers, or its own if the count won the race
    // on a busy machine. Never the personal account's 11%.
    assert.ok(['WE 5h -- · wk --', 'WE day 5M · wk 5M'].includes(res.out), res.out)
    assert.equal(readSession(box.state, 'sess-e').key, ent.key)
    await settle(box)
    assert.equal(collect(box, ent, { session_id: 'sess-e', cwd: '/code/a' }).out, 'WE day 5M · wk 5M')
    await settle(box)
    // nothing under the personal key changed, and the windowed account had no token scan
    assert.deepEqual(readdirSync(join(box.state, 'acct')).sort(), [`${personal.key}.json`, `${ent.key}.tokens-cache.json`, `${ent.key}.tokens.json`].sort())
    assert.equal(readFileSync(acctFile(box.state, personal.key), 'utf8'), before)
  })

  it("keeps a busy pane's numbers when an idle pane on the same login renders later", () => {
    const box = sandbox()
    const work = box.account('work')
    const idleTranscript = join(box.root, 'idle.jsonl')
    writeFileSync(idleTranscript, '')
    const threeHoursAgo = (Date.now() - 3 * HOUR) / 1000
    utimesSync(idleTranscript, threeHoursAgo, threeHoursAgo)

    collect(box, work, { session_id: 'busy', rate_limits: { five_hour: live(62, 4 * HOUR), seven_day: live(31, 70 * HOUR) } })
    const file = acctFile(box.state, work.key)
    const before = readFileSync(file, 'utf8')
    utimesSync(file, 1, 1)
    // the idle pane still holds the previous 5h window and an older weekly figure
    collect(box, work, { session_id: 'idle', transcript_path: idleTranscript, rate_limits: { five_hour: live(97, -HOUR), seven_day: live(24, 70 * HOUR) } })
    assert.equal(readFileSync(file, 'utf8'), before)
    assert.equal(statSync(file).mtimeMs, 1000, 'an unchanged account file is not rewritten')
    // and the busy pane rendering again with the same numbers does not rewrite it either
    collect(box, work, { session_id: 'busy', rate_limits: JSON.parse(before).limits })
    assert.equal(statSync(file).mtimeMs, 1000)
  })

  it('runs the status line it wraps with the same input, output and exit code untouched', async () => {
    const box = sandbox()
    const work = box.account('work')
    const other = box.account('')
    const seen = join(box.root, 'seen.json')
    box.writeManifest({ wrapped: { [work.key]: `cat > '${seen}'; printf 'my \\033[36mown\\033[0m line\\nsecond'; exit 3` } })
    const input = { session_id: 'sess-w', cwd: '/code/b', rate_limits: { five_hour: live(40, HOUR) }, extra: 'kept' }
    const res = collect(box, work, input)
    assert.equal(res.out, 'my \u001b[36mown\u001b[0m line\nsecond')
    assert.equal(res.code, 3)
    assert.deepEqual(JSON.parse(readFileSync(seen, 'utf8')), input)
    assert.equal(readJson(acctFile(box.state, work.key)).limits.five_hour.used_percentage, 40)
    // the manifest holds nothing for the other account, so it gets the default line
    assert.equal(noLeft(collect(box, other, { session_id: 'sess-p' }).out), '5h -- · wk --')
    await settle(box)
  })

  it("puts the session's loadout on the end of the first line, unless accounts.json turns it off", async () => {
    const box = sandbox()
    const work = box.account('work')
    const strip = (t) => t.replace(/\u001b\[[0-9;]*m/g, '')
    box.writeManifest({ wrapped: { [work.key]: "printf 'branch:main\\nstats\\n'; exit 2" } })
    const lo = { FLEET_LOADOUT: 'base+comms', FLEET_LOADOUT_ADD: 'browser' }
    const res = collect(box, work, { session_id: 'sess-w' }, lo)
    assert.equal(strip(res.out), 'branch:main | lo:base,comms,browser\nstats\n')
    assert.equal(res.code, 2)
    // no loadout: the wrapped output, byte for byte
    assert.equal(collect(box, work, { session_id: 'sess-w' }).out, 'branch:main\nstats\n')
    // nothing wrapped: on the default line
    box.writeManifest({ wrapped: {} })
    assert.match(strip(collect(box, work, { session_id: 'sess-w' }, { FLEET_LOADOUT: 'coordinator' }).out), /^work .+ \| lo:coordinator$/)
    writeFileSync(box.configFile, JSON.stringify({ statusLine: { loadout: false } }))
    assert.equal(strip(collect(box, work, { session_id: 'sess-w' }, { FLEET_LOADOUT: 'coordinator' }).out).includes('lo:'), false)
    await settle(box)
  })

  it('formats the loadout segment and places it on the first line', () => {
    const strip = (t) => t.replace(/\u001b\[[0-9;]*m/g, '')
    assert.equal(strip(loadoutSegment({ FLEET_LOADOUT: 'coordinator' })), 'lo:coordinator')
    assert.equal(strip(loadoutSegment({ FLEET_LOADOUT: 'base', FLEET_LOADOUT_ADD: 'browser,base' })), 'lo:base,browser')
    assert.equal(loadoutSegment({}), '')
    assert.equal(strip(withSegment('one line  ', 'S')), 'one line | S')
    assert.equal(strip(withSegment('a\r\nb', 'S')), 'a | S\r\nb')
    assert.equal(withSegment('', 'S'), 'S\n')
    assert.equal(withSegment('x\n', ''), 'x\n')
  })

  it('does not wrap itself again, and survives a wrapped command that fails or ignores its input', () => {
    const box = sandbox()
    const work = box.account('work')
    box.writeManifest({ wrapped: { [work.key]: `'${process.execPath}' '${COLLECT}'` } })
    const res = collect(box, work, { session_id: 'sess-w', rate_limits: { five_hour: live(40, HOUR) } })
    assert.equal(res.code, 0)
    assert.equal(noLeft(res.out), 'work 5h 40% · wk --')

    box.writeManifest({ wrapped: { [work.key]: '/nonexistent/statusline' } })
    assert.equal(collect(box, work, { session_id: 'sess-w' }).code, 127)
    box.writeManifest({ wrapped: { [work.key]: 'printf ok' } })
    assert.equal(collect(box, work, { session_id: 'sess-w', pad: 'x'.repeat(300_000) }).out, 'ok')
  })

  it('prints a line and exits 0 on input that is not a status line payload', () => {
    const box = sandbox()
    const work = box.account('work')
    for (const input of ['', 'not json', '[]', '{"session_id":"../../x","rate_limits":"nope"}']) {
      const res = collect(box, work, input)
      assert.equal(res.code, 0, input)
      assert.equal(res.out, 'work 5h -- · wk --', input)
      assert.equal(res.err, '', input)
    }
    assert.deepEqual(readdirSync(box.state), [])
  })
})

describe('usage collector: the pane tells Herdr its account', () => {
  const STALE = 30 * MIN

  /** Wait for the detached herdr calls to land in the stand-in's log. */
  async function calls(box, n) {
    for (let i = 0; i < 1500 && box.herdrCalls().length < n; i++) await new Promise((done) => setTimeout(done, 20))
    return box.herdrCalls()
  }

  function setup() {
    const box = sandbox()
    const work = box.account('work')
    box.writeConfig({ accounts: [{ id: 'work', label: 'W', configDir: work.dir }] })
    const env = { FLEET_HERDR_BIN: box.herdr(), HERDR_PANE_ID: 'w3:p4' }
    const input = (pct) => ({ session_id: 'sess-w', cwd: '/code/b', rate_limits: { five_hour: live(pct, HOUR), seven_day: live(60, 50 * HOUR) } })
    return { box, work, env, input }
  }

  it('reports the label and the numbers once, then only what changes', async () => {
    const { box, work, env, input } = setup()
    assert.equal(noLeft(collect(box, work, input(40), env).out), 'W 5h 40% · wk 60%')
    const first = await calls(box, 2)
    assert.equal(first.length, 2)
    assert.match(first.find((c) => c.includes('account=')), new RegExp(`^pane report-metadata w3:p4 --source fleet-usage-account --seq \\d+ --ttl-ms ${PANE_ACCOUNT_TTL_MS} --token account=W$`))
    assert.match(first.find((c) => c.includes('usage=')), new RegExp(`^pane report-metadata w3:p4 --source fleet-usage-numbers --seq \\d+ --ttl-ms ${STALE} --token usage=40%·60%$`))
    const told = readSession(box.state, 'sess-w').told
    assert.deepEqual([told.pane, told.account, told.usage], ['w3:p4', 'W', '40%·60%'])

    // the same numbers again: Herdr is not called
    collect(box, work, input(40), env)
    // one number moved: one call, for the numbers only, with a later sequence number
    collect(box, work, input(41), env)
    const after = await calls(box, 3)
    assert.equal(after.length, 3)
    assert.match(after[2], /--token usage=41%·60%$/)
    const seq = (c) => Number(c.match(/--seq (\d+)/)[1])
    assert.ok(seq(after[2]) > Math.max(seq(after[0]), seq(after[1])))
    // the session record still says which account and pane it is
    const rec = readSession(box.state, 'sess-w')
    assert.deepEqual([rec.key, rec.pane, rec.told.usage], [work.key, 'w3:p4', '41%·60%'])
  })

  it('stays quiet outside Herdr, without a herdr, and for input with no session', async () => {
    const { box, work, env, input } = setup()
    collect(box, work, input(40), { FLEET_HERDR_BIN: env.FLEET_HERDR_BIN })
    collect(box, work, input(40), { HERDR_PANE_ID: 'w3:p4' })
    assert.equal(collect(box, work, { cwd: '/code/b' }, env).code, 0)
    await new Promise((done) => setTimeout(done, 150))
    assert.deepEqual(box.herdrCalls(), [])
    assert.equal(readSession(box.state, 'sess-w').told, undefined)
  })

  it('names a config dir that is not in accounts.json after its folder, and marks a changed organisation', () => {
    const { box, work, env, input } = setup()
    const lab = box.account('lab')
    const started = []
    const start = (herdr, args) => started.push(args.join(' '))
    const run = (account, session) => {
      const scoped = { ...box.env, ...env, CLAUDE_CONFIG_DIR: account.dir }
      const mine = record({ ...input(12), session_id: session }, { env: scoped })
      return reportPane(mine, { session_id: session }, { env: scoped, start })
    }
    assert.equal(run(lab, 'sess-l').length, 2)
    assert.match(started[0], /--token account=lab$/)
    assert.match(started[1], /--token usage=12%·60%$/)
    // lab's numbers are its own: work, with none yet, says so
    box.writeConfig({ accounts: [{ id: 'work', label: 'W', configDir: work.dir, org: 'aaaa1111' }] })
    writeJson(seenFile(box.state, work.key), { configDir: work.dir, org: 'bbbb2222' })
    started.length = 0
    const scoped = { ...box.env, ...env, CLAUDE_CONFIG_DIR: work.dir }
    reportPane({ key: work.key, configDir: work.dir, state: box.state }, { session_id: 'sess-w' }, { env: scoped, start })
    assert.deepEqual(started, [])
    writeSession({ state: box.state, id: 'sess-w', key: work.key, configDir: work.dir, pane: 'w3:p4' })
    reportPane({ key: work.key, configDir: work.dir, state: box.state }, { session_id: 'sess-w' }, { env: scoped, start })
    assert.match(started[0], /--token account=W\?$/)
    assert.match(started[1], /--token usage=--$/)
  })

  it('sends again before a token expires in Herdr, and at once when the pane changes', () => {
    const tokens = { account: 'W', usage: '40%·60%' }
    const t0 = 1_800_000_000_000
    const first = paneReports(undefined, { pane: 'p1', tokens, now: t0, usageTtlMs: STALE })
    assert.deepEqual(first.calls.map((c) => c.at(-1)), ['account=W', 'usage=40%·60%'])
    assert.deepEqual(first.calls.map((c) => Number(c[6])), [t0, t0 + 1])
    assert.deepEqual(first.told, { v: 2, pane: 'p1', account: 'W', accountAt: t0, usage: '40%·60%', usageAt: t0, seq: t0 + 1 })
    // each token has a source of its own: sent together from one source, Herdr would drop whichever of the
    // two landed second-to-last in its order (it keeps one sequence per source)
    assert.deepEqual(first.calls.map((c) => c[4]), ['fleet-usage-account', 'fleet-usage-numbers'])
    // what a collector that used one source says it sent counts as never sent
    const { v, ...old } = first.told
    assert.deepEqual(paneReports(old, { pane: 'p1', tokens, now: t0 + MIN, usageTtlMs: STALE }).calls.map((c) => c.at(-1)), ['account=W', 'usage=40%·60%'])

    assert.deepEqual(paneReports(first.told, { pane: 'p1', tokens, now: t0 + 9 * MIN, usageTtlMs: STALE }), { calls: [], told: null })
    // a third of the numbers' lifetime has passed: they are sent again, the label is not
    const again = paneReports(first.told, { pane: 'p1', tokens, now: t0 + 11 * MIN, usageTtlMs: STALE })
    assert.deepEqual(again.calls.map((c) => c.at(-1)), ['usage=40%·60%'])
    assert.equal(again.told.accountAt, t0)
    // and the label after a third of its own
    const later = paneReports(again.told, { pane: 'p1', tokens, now: t0 + 5 * HOUR, usageTtlMs: STALE })
    assert.deepEqual(later.calls.map((c) => c.at(-1)), ['account=W', 'usage=40%·60%'])

    // the session's pane id changed: everything goes to the new pane
    const moved = paneReports(first.told, { pane: 'p2', tokens, now: t0 + MIN, usageTtlMs: STALE })
    assert.deepEqual(moved.calls.map((c) => [c[2], c.at(-1)]), [['p2', 'account=W'], ['p2', 'usage=40%·60%']])
    // a clock that went backwards never reuses a sequence number
    const back = paneReports(first.told, { pane: 'p1', tokens: { account: 'W', usage: '41%·60%' }, now: t0 - HOUR, usageTtlMs: STALE })
    assert.deepEqual(back.calls.map((c) => Number(c[6])), [t0 + 2])
    // control characters never reach the command line
    assert.equal(paneReports(undefined, { pane: 'p1', tokens: { account: 'A\nB', usage: '--' }, now: t0, usageTtlMs: STALE }).calls[0].at(-1), 'account=A B')
  })
})

describe('footer version, bottom right', () => {
  const strip = (s) => s.replace(/\x1b\[[0-9;]*m/g, '')
  const sid = '11111111-2222-3333-4444-555555555555'
  it("shows the session's own version, grey; yellow with the installed one when it is older", async () => {
    const { mkdtempSync, mkdirSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const root = mkdtempSync(join(tmpdir(), 'ver-'))
    mkdirSync(join(root, 'fleet', 'agents'), { recursive: true })
    writeFileSync(join(root, 'fleet', 'agents', `${sid}.json`), JSON.stringify({ session: sid, fleet: '0.43.3' }))
    const env = { XDG_STATE_HOME: root, HOME: root }
    assert.equal(strip(versionSegment({ session_id: sid }, { env, installed: '0.43.3' })), 'v0.43.3')
    assert.ok(versionSegment({ session_id: sid }, { env, installed: '0.43.3' }).startsWith('\x1b[90m'))
    const old = versionSegment({ session_id: sid }, { env, installed: '0.43.10' })
    assert.equal(strip(old), 'v0.43.3 ↑0.43.10')
    assert.ok(old.startsWith('\x1b[33m'))
    assert.equal(strip(versionSegment({ session_id: 'nope' }, { env, installed: '1.2.3' })), 'v1.2.3')
    assert.equal(versionSegment({}, { env }), '')
    // #476: a record with no version comes from a fleet older than 0.43.5, so the session is behind
    const sid2 = '11111111-2222-3333-4444-666666666666'
    writeFileSync(join(root, 'fleet', 'agents', `${sid2}.json`), JSON.stringify({ session: sid2 }))
    const pre = versionSegment({ session_id: sid2 }, { env, installed: '0.46.0' })
    assert.equal(strip(pre), 'v<0.43.5 ↑0.46.0')
    assert.ok(pre.startsWith('\x1b[33m'))
  })
  it('goes on the end of the last non-empty line', () => {
    assert.equal(withTail('a | b\nDVB | 5h\n', 'v1'), 'a | b\nDVB | 5h  v1\n')
    assert.equal(withTail('one\n\n', 'v1'), 'one  v1\n\n')
    assert.equal(withTail('', 'v1'), 'v1\n')
    assert.equal(withTail('x\n', ''), 'x\n')
  })
})
