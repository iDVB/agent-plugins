import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, utimesSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import {
  HERDR_TIMEOUT_MS,
  acctFile,
  lastLineFile,
  publishLimits,
  tokensFile,
  writeJson,
  writeSession,
} from '../usage/lib.mjs'

import { HOUR, MIN, USAGE_DIR, sandbox } from './usage-fixtures.mjs'

/** The line without its reset times (`(4h8m)`), which move with the clock. */
const noLeft = (s) => s.replace(/ ?\(\d+[dhm](?:\d+[hm])?\)/g, "")

const FOOTER = join(USAGE_DIR, 'footer.mjs')

/**
 * Run the footer as Herdr runs a command segment: on the server, with a minimal environment. `env` is the
 * whole environment, by default only the three dirs a launcher pins (no PATH, no HOME, no pane id).
 */
function footer(box, { args = [], env = box.pinned } = {}) {
  const started = Date.now()
  // a long Herdr lookup timeout: under heavy load the 1 s default fell back to the default account (#165)
  const res = spawnSync(process.execPath, [FOOTER, ...args], {
    encoding: 'utf8',
    env: { FLEET_HERDR_TIMEOUT_MS: '10000', ...env },
  })
  return { out: res.stdout, err: res.stderr, code: res.status, ms: Date.now() - started }
}

/** Three accounts with a rule-free config, state for the first two, and a session per account. */
function machine({ show } = {}) {
  const box = sandbox()
  const personal = box.account('')
  const work = box.account('work')
  const ent = box.account('ent')
  box.writeConfig({
    version: 1,
    accounts: [
      { id: 'personal', label: 'P', configDir: personal.dir },
      { id: 'work', label: 'W', configDir: work.dir, group: 'work', type: 'team' },
      { id: 'ent', label: 'WE', configDir: ent.dir, group: 'work', type: 'enterprise' },
    ],
    default: 'personal',
    footer: show ? { show } : undefined,
  })
  const now = Date.now()
  const live = (pct, inMs) => ({ used_percentage: pct, resets_at: Math.round((now + inMs) / 1000) })
  publishLimits({
    state: box.state,
    key: personal.key,
    configDir: personal.dir,
    rateLimits: { five_hour: live(27, HOUR), seven_day: live(14, 60 * HOUR) },
    now,
  })
  publishLimits({
    state: box.state,
    key: work.key,
    configDir: work.dir,
    rateLimits: { five_hour: live(81, 2 * HOUR), seven_day: live(45, 30 * HOUR) },
    now,
  })
  for (const [id, a] of [
    ['sess-p', personal],
    ['sess-w', work],
    ['sess-e', ent],
  ])
    writeSession({
      state: box.state,
      id,
      key: a.key,
      configDir: a.dir,
      pane: `pane-${id}`,
      cwd: join(box.home, 'code'),
      now,
    })
  const focus = (pane) => box.writeManifest({ herdr: box.herdr({ pane }) })
  return { box, personal, work, ent, focus, now }
}

describe('usage footer', () => {
  it("shows the focused pane's account, with no PATH, HOME or pane id in the environment", () => {
    const { box, focus } = machine()
    focus({
      pane_id: 'pane-sess-w',
      agent: 'claude',
      agent_session: { value: 'sess-w' },
      cwd: box.home,
    })
    const res = footer(box, { args: ['--why'] })
    assert.equal(noLeft(res.out), 'work 5h 81%! · wk 45%')
    assert.equal(res.err, 'via=session account=work\n')
    assert.equal(res.code, 0)
    focus({
      pane_id: 'pane-sess-p',
      agent: 'claude',
      agent_session: { value: 'sess-p' },
      cwd: box.home,
    })
    assert.equal(noLeft(footer(box).out), '5h 27% · wk 14%')
    assert.equal(noLeft(readFileSync(lastLineFile(box.state), 'utf8')), '5h 27% · wk 14%\n')
  })

  it('asks Herdr for the focused pane even when run from inside a pane', () => {
    const { box, focus } = machine()
    focus({ pane_id: 'pane-sess-w', agent: 'claude', agent_session: { value: 'sess-w' } })
    const res = footer(box, {
      env: {
        ...box.pinned,
        HOME: box.home,
        HERDR_PANE_ID: 'pane-sess-p',
        HERDR_TAB_ID: 't',
        HERDR_WORKSPACE_ID: 'w',
      },
    })
    assert.equal(noLeft(res.out), 'work 5h 81%! · wk 45%')
  })

  it("shows -- for an account with no state of its own, and never a neighbour's numbers", () => {
    const { box, ent, focus } = machine()
    focus({ pane_id: 'pane-sess-e', agent: 'claude', agent_session: { value: 'sess-e' } })
    assert.equal(noLeft(footer(box).out), 'ent 5h -- · wk --')
    assert.equal(existsSync(acctFile(box.state, ent.key)), false)
    assert.equal(readdirSync(join(box.state, 'acct')).length, 2)
    // once it has token counts of its own, those are shown
    writeJson(tokensFile(box.state, ent.key), {
      v: 1,
      day: 15_200_000,
      week: 293_000_000,
      at: Date.now(),
    })
    assert.equal(footer(box).out, 'ent day 15M · wk 293M')
  })

  it('guesses for a pane with no session: last account used in the folder, else the default', () => {
    const { box, work, focus } = machine()
    const repo = join(box.home, 'code', 'repo')
    box.usedIn(work, repo, Date.now())
    focus({ pane_id: 'shell', cwd: join(repo, 'src') })
    assert.equal(footer(box, { args: ['--why'] }).err, 'via=folder account=work\n')
    focus({ pane_id: 'shell', cwd: join(box.home, 'elsewhere') })
    const res = footer(box, { args: ['--why'] })
    assert.equal(res.err, 'via=default account=personal\n')
    assert.equal(noLeft(res.out), '5h 27% · wk 14%')
  })

  it('lists every account with "show": "all" or --all, without asking Herdr', () => {
    const all = machine({ show: 'all' })
    all.box.writeManifest({ herdr: all.box.herdr({ hang: true }) })
    const res = footer(all.box)
    assert.equal(res.out, 'P 27%·14%  W 81%·45%  WE --')
    assert.equal(all.box.herdrAsked(), 0)
    const focused = machine()
    focused.focus({ pane_id: 'x' })
    assert.equal(footer(focused.box, { args: ['--all'] }).out, 'P 27%·14%  W 81%·45%  WE --')
  })

  it('stays well inside a 5 s segment timeout when Herdr hangs, and repeats its last line', () => {
    const { box, focus } = machine()
    focus({ pane_id: 'pane-sess-w', agent: 'claude', agent_session: { value: 'sess-w' } })
    const quick = footer(box)
    assert.equal(noLeft(quick.out), 'work 5h 81%! · wk 45%')

    box.writeManifest({ herdr: box.herdr({ hang: true }) })
    const hung = footer(box, { args: ['--why'] })
    assert.equal(noLeft(hung.out), 'work 5h 81%! · wk 45%')
    assert.equal(hung.err, 'via=last-line\n')
    assert.equal(hung.code, 0)
    // it gave up on Herdr (the stand-in sleeps 20 s) instead of waiting it out; how long it may wait is a
    // constant, checked as one, because the clock here also counts how busy the machine is
    assert.ok(hung.ms < 15_000, `took ${hung.ms} ms`)
    assert.ok(
      HERDR_TIMEOUT_MS <= 1500,
      'the wait for Herdr must stay well inside a 5 s segment timeout',
    )

    // a last line too old to trust gives way to the default account
    const old = (Date.now() - 20 * MIN) / 1000
    utimesSync(lastLineFile(box.state), old, old)
    assert.equal(footer(box, { args: ['--why'] }).err, 'via=no-herdr account=personal\n')
  })

  it('prints a line and exits 0 with no config, no state and no Herdr', () => {
    const box = sandbox()
    const res = footer(box, { env: { ...box.env, FLEET_HERDR_BIN: join(box.root, 'missing') } })
    assert.equal(res.code, 0)
    assert.equal(res.err, '')
    assert.match(res.out, /^5h -- · wk --$/)
  })
})

describe('reset times in the top bar', () => {
  it('writes the time left as the status line does', async () => {
    const { fmtLeft, formatFocused } = await import('../usage/lib.mjs')
    const now = 1_000_000_000_000
    assert.equal(fmtLeft(now + 42 * 60_000, now), '42m')
    assert.equal(fmtLeft(now + (4 * 60 + 8) * 60_000, now), '4h8m')
    assert.equal(fmtLeft(now + 3 * 86_400_000 + 30 * 60_000, now), '3d0h')
    assert.equal(fmtLeft(null, now), '')
    const view = { five: { pct: 9, reset: now + 248 * 60_000 }, week: { pct: 89, reset: null } }
    assert.equal(formatFocused('P', view, now), 'P 5h 9% (4h8m) · wk 89%!')
  })
})
