import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import {
  acctFile,
  manifestFile,
  readJson,
  readSession,
  seenFile,
  writeJson,
} from '../usage/lib.mjs'
import {
  MARK,
  RUNTIME_SCRIPTS,
  applyChanges,
  compareVersions,
  detect,
  doctor,
  editTabBar,
  footerCommand,
  hook,
  lineDiff,
  planChanges,
  planFile,
  pluginVersion,
  readPlan,
  remove,
  report,
  restoreTabBar,
  segmentLine,
  status,
  statusLineCommand,
  tabBarInfo,
  unwrapSettings,
  withPlan,
  wrapSettings,
} from '../usage/setup.mjs'

import { HOUR, MIN, USAGE_DIR, sandbox } from './usage-fixtures.mjs'

/** The line without its reset times (`(4h8m)`), which move with the clock. */
const noLeft = (s) => s.replace(/ ?\(\d+[dhm](?:\d+[hm])?\)/g, "")

const SETUP = join(USAGE_DIR, 'setup.mjs')
const OURS = '/bin/sh "$HOME/.local/share/fleet/usage/statusline.sh"'

const TOML = `[ui]
sidebar_width = 30
tab_bar_right_separator = " # "
tab_bar_right = [
  { type = "zoom" },
  # the old readout
  { type = "command", command = "exec \\"$HOME/bin/old-usage\\" # not a comment", interval_seconds = 60, timeout_seconds = 5 },
  { type = "datetime", format = "%H:%M" }
]

[ui.toast]
enabled = true
`

/** Three accounts as a person might have them: one personal, two logins of one company sharing settings. */
function machine() {
  const box = sandbox()
  const personal = box.account('')
  const work = box.account('work')
  const ent = box.account('work-ent')
  box.login(personal, {
    type: 'claude_max',
    orgName: "someone@example.com's Organization",
    folders: [join(box.home, 'code', 'mine')],
  })
  box.login(work, {
    type: 'claude_team',
    seat: 'team_tier_1',
    orgName: 'Acme Inc',
    email: 'a@acme.test',
    orgId: 'aaaaaaaa-0000-0000-0000-000000000001',
  })
  box.login(ent, {
    type: 'claude_enterprise',
    seat: 'enterprise_usage_based',
    orgName: 'Acme Health',
    email: 'a@acme.test',
    orgId: 'aaaaaaaa-0000-0000-0000-000000000002',
  })
  mkdirSync(join(box.home, 'code', 'mine'), { recursive: true })
  const echo = (word) => `cat >/dev/null; printf 'own line of ${word}'`
  const personalSettings = box.settings(
    personal,
    `{\n    "model": "x",\n    "statusLine": {\n        "type": "command",\n        "command": ${JSON.stringify(echo('personal'))},\n        "padding": 0\n    },\n    "env": { "SECRET": "never-read" }\n}\n`,
  )
  const workSettings = box.settings(work, {
    statusLine: { type: 'command', command: echo('work') },
    permissions: { allow: [] },
  })
  symlinkSync(workSettings, join(ent.dir, 'settings.json'))
  mkdirSync(join(ent.dir, 'projects'))
  box.writeHerdrConfig(TOML)
  const env = {
    ...box.env,
    FLEET_HERDR_BIN: box.herdr({
      pane: { pane_id: 'p1', agent: 'claude', agent_session: { value: 'sess-w' } },
    }),
  }
  const apply = (plan = detect({ env }).plan) => {
    const changes = planChanges(plan, { env })
    return { changes, ...applyChanges(changes) }
  }
  return { box, env, personal, work, ent, personalSettings, workSettings, apply }
}

describe('usage setup: settings.json', () => {
  const raw =
    '{\n\t"model": "x",\n\t"statusLine": { "type": "command", "command": "my-line --flag", "padding": 0 },\n\t"env": { "A": "1" }\n}\n'

  it('swaps the command in place and leaves the rest of the file as it was', () => {
    const { text, original, changed } = wrapSettings(raw, OURS)
    assert.equal(changed, true)
    assert.deepEqual(original, { type: 'command', command: 'my-line --flag', padding: 0 })
    assert.equal(text, raw.replace('"my-line --flag"', JSON.stringify(OURS)))
    assert.deepEqual(wrapSettings(text, OURS), {
      text,
      original: { type: 'command', command: OURS, padding: 0 },
      changed: false,
    })
    assert.deepEqual(unwrapSettings(text, OURS, original), { text: raw, changed: true })
  })

  it('adds a status line where there was none, and takes it out again', () => {
    const before = '{\n    "model": "x"\n}\n'
    const { text, original } = wrapSettings(before, OURS)
    assert.equal(original, null)
    assert.equal(
      text,
      `{\n    "model": "x",\n    "statusLine": {\n        "type": "command",\n        "command": ${JSON.stringify(OURS)}\n    }\n}\n`,
    )
    assert.equal(unwrapSettings(text, OURS, null).text, before)
  })

  it('creates the file when there is none, and remove deletes only a file it created', () => {
    const { text, original } = wrapSettings(null, OURS)
    assert.equal(original, null)
    assert.deepEqual(JSON.parse(text), { statusLine: { type: 'command', command: OURS } })
    assert.equal(unwrapSettings(text, OURS, null, true).text, null)
    assert.equal(unwrapSettings(text, OURS, null, false).text, '{}\n')
  })

  it('keeps the other keys of a status line it cannot swap in place', () => {
    const twice =
      '{ "note": "my-line", "statusLine": { "type": "command", "command": "my-line", "padding": 2 } }'
    const { text, original } = wrapSettings(twice, OURS)
    assert.deepEqual(JSON.parse(text), {
      note: 'my-line',
      statusLine: { type: 'command', command: OURS, padding: 2 },
    })
    assert.deepEqual(JSON.parse(unwrapSettings(text, OURS, original).text), JSON.parse(twice))
  })

  it('leaves a status line somebody changed since, and refuses a file that is not JSON', () => {
    const { text, original } = wrapSettings(raw, OURS)
    const edited = text.replace(JSON.stringify(OURS), '"something-else"')
    assert.deepEqual(unwrapSettings(edited, OURS, original), { text: edited, changed: false })
    assert.throws(() => wrapSettings('{ not json', OURS))
    assert.throws(() => wrapSettings('[]', OURS), /not an object/)
  })
})

describe('usage setup: Herdr tab bar', () => {
  const cmd = "/bin/sh '/opt/fleet/footer.sh'"

  it('reads the shape, the segments and our line', () => {
    assert.deepEqual(tabBarInfo(TOML).shape, 'multiline')
    assert.equal(tabBarInfo(TOML).segments.length, 3)
    assert.equal(tabBarInfo(TOML).marked, null)
    assert.equal(tabBarInfo('[ui]\ntab_bar_right = [{ type = "zoom" }]\n').shape, 'other')
    assert.equal(tabBarInfo('[ui]\nsidebar_width = 30\n').shape, 'missing')
    assert.equal(
      tabBarInfo('tab_bar_right = [\n  { type = "zoom",\n    x = 1 },\n]\n').shape,
      'other',
    )
  })

  it('appends one marked line, giving the segment before it its comma', () => {
    const { text, status, line } = editTabBar(TOML, { command: cmd })
    assert.equal(status, 'added')
    assert.equal(
      line,
      `{ type = "command", command = "/bin/sh '/opt/fleet/footer.sh'", interval_seconds = 15, timeout_seconds = 5 }, ${MARK}`,
    )
    assert.equal(
      text,
      TOML.replace(
        '  { type = "datetime", format = "%H:%M" }\n]',
        `  { type = "datetime", format = "%H:%M" },\n  ${line}\n]`,
      ),
    )
    assert.equal(tabBarInfo(text).marked, line)
    assert.equal(tabBarInfo(text).segments.length, 3)
  })

  it('adding again changes nothing; a new interval updates the one line', () => {
    const first = editTabBar(TOML, { command: cmd })
    assert.deepEqual(editTabBar(first.text, { command: cmd }), {
      text: first.text,
      status: 'unchanged',
      line: first.line,
      replaced: null,
    })
    const slower = editTabBar(first.text, { command: cmd, intervalSeconds: 30 })
    assert.equal(slower.status, 'updated')
    assert.equal(slower.text, first.text.replace('interval_seconds = 15', 'interval_seconds = 30'))
    assert.equal(slower.text.split(MARK).length, 2)
  })

  it('switches an older segment off and takes its place', () => {
    const { text, status, replaced, line } = editTabBar(TOML, {
      command: cmd,
      replace: 'old-usage',
    })
    assert.equal(status, 'added')
    assert.match(replaced, /^\{ type = "command", command = "exec .*old-usage/)
    assert.equal(
      text,
      TOML.replace(`  ${replaced}`, `  # fleet-usage-replaced: ${replaced}\n  ${line}`),
    )
    assert.equal(tabBarInfo(text).segments.length, 2)
    // again, with the same plan: nothing to do
    assert.equal(editTabBar(text, { command: cmd, replace: 'old-usage' }).status, 'unchanged')
    assert.throws(
      () => editTabBar(TOML, { command: cmd, replace: 'no-such-thing' }),
      /no tab_bar_right segment/,
    )
    assert.throws(() => editTabBar(TOML, { command: cmd, replace: 'type =' }), /matches 3/)
  })

  it('does not touch a shape it does not know: the line is handed back to paste', () => {
    for (const text of [
      '[ui]\ntab_bar_right = [{ type = "zoom" }]\n',
      '[ui]\nsidebar_width = 30\n',
    ]) {
      const out = editTabBar(text, { command: cmd })
      assert.equal(out.status, 'manual')
      assert.equal(out.text, text)
      assert.equal(out.line, segmentLine(cmd))
    }
  })

  it('remove takes the line out and switches a replaced segment back on', () => {
    const withComma = TOML.replace('"%H:%M" }\n', '"%H:%M" },\n')
    assert.deepEqual(restoreTabBar(editTabBar(withComma, { command: cmd }).text), {
      text: withComma,
      changed: true,
    })
    assert.deepEqual(
      restoreTabBar(editTabBar(withComma, { command: cmd, replace: 'old-usage' }).text),
      { text: withComma, changed: true },
    )
    // the comma it had to add stays: still valid TOML
    assert.equal(restoreTabBar(editTabBar(TOML, { command: cmd }).text).text, withComma)
    assert.deepEqual(restoreTabBar(TOML), { text: TOML, changed: false })
  })
})

describe('usage setup: detect', () => {
  it('finds the config dirs, what plan each is on, and which belong together', () => {
    const { box, env, personal, work, ent } = machine()
    mkdirSync(join(box.home, '.claude-empty'))
    writeFileSync(join(box.home, '.claude-notes.txt'), 'not a dir')
    const d = detect({ env })
    assert.deepEqual(
      d.accounts.map((a) => [a.id, a.label, a.configDir, a.type, a.group]),
      [
        ['personal', 'P', personal.dir, 'max', undefined],
        ['work', 'W', work.dir, 'team', 'acme'],
        ['work-ent', 'WE', ent.dir, 'enterprise', 'acme'],
      ],
    )
    assert.equal(d.default, 'personal')
    assert.deepEqual(d.accounts[2].sharesSettingsWith, [work.key])
    assert.match(d.accounts[1].org, /^[0-9a-f]{8}$/)
    assert.notEqual(d.accounts[1].org, d.accounts[2].org)
    assert.deepEqual(d.plan.accounts[1], {
      id: 'work',
      label: 'W',
      configDir: '~/.claude-work',
      group: 'acme',
      type: 'team',
      org: d.accounts[1].org,
    })
    assert.deepEqual(d.plan.herdr, { replace: null, intervalSeconds: 15 })
    assert.equal(d.herdr.shape, 'multiline')
  })

  it('reports without printing an email, a setting value or anything else from .claude.json', () => {
    const { env } = machine()
    const d = detect({ env })
    const text = report(d, planChanges(d.plan, { env }))
    assert.match(text, /3 Claude accounts found/)
    assert.match(text, /team \(Acme Inc\)/)
    assert.match(text, /settings\.json shared with work-ent/)
    assert.match(text, /personal: ~\/code\/mine/)
    assert.match(
      text,
      /\+ {3}\{ type = "command", command = "\/bin\/sh '.*footer\.sh'", interval_seconds = 15/,
    )
    for (const leak of [
      'example.com',
      'acme.test',
      'never-read',
      'SECRET',
      'decoy',
      'aaaaaaaa-0000',
    ])
      assert.ok(!text.includes(leak), leak)
  })

  it('keeps the names a person already gave, and suggests for a new config dir only', () => {
    const { box, env, work } = machine()
    box.writeConfig({
      accounts: [{ id: 'job', label: 'J', configDir: '~/.claude-work', group: 'g' }],
      default: 'job',
      footer: { show: 'all' },
    })
    const d = detect({ env })
    assert.deepEqual(
      d.accounts.map((a) => [a.id, a.label, a.group]),
      [
        ['personal', 'P', undefined],
        ['job', 'J', 'g'],
        ['work-ent', 'WE', 'acme'],
      ],
    )
    assert.equal(d.default, 'job')
    assert.equal(d.plan.footer.show, 'all')
    assert.equal(d.accounts[1].key, work.key)
  })

  it('refuses a plan that could not be applied as written', () => {
    const { box, env } = machine()
    const p = detect({ env }).paths
    const good = detect({ env }).plan
    const bad = (change, re) => assert.throws(() => readPlan({ ...good, ...change }, p), re)
    bad({ accounts: [] }, /no accounts/)
    bad({ accounts: [{ ...good.accounts[0], id: '../x' }] }, /plain name/)
    bad({ accounts: [good.accounts[0], { ...good.accounts[1], id: 'personal' }] }, /two accounts/)
    bad({ accounts: [good.accounts[0], { ...good.accounts[0], id: 'again' }] }, /listed twice/)
    bad({ accounts: [{ ...good.accounts[0], configDir: join(box.home, 'nope') }] }, /not a folder/)
    bad(
      { accounts: [{ ...good.accounts[0], configDir: join(box.home, 'code') }] },
      /does not look like/,
    )
    bad({ default: 'nobody' }, /default/)
    bad({ footer: { show: 'some' } }, /footer\.show/)
    bad({ herdr: { replace: '  ' } }, /herdr\.replace/)
    bad({ herdr: { intervalSeconds: 1 } }, /intervalSeconds/)
    assert.equal(readPlan(good, p).accounts.length, 3)
  })
})

describe('usage setup: apply, and what it leaves running', () => {
  it('writes the accounts, the runtime, each status line once, and the Herdr line, with backups', () => {
    const { box, env, personal, work, ent, personalSettings, workSettings, apply } = machine()
    const beforePersonal = readFileSync(personalSettings, 'utf8')
    const { changes, backups } = apply()
    assert.deepEqual(changes.problems, [])
    const command = statusLineCommand(changes.p)
    assert.equal(command, `/bin/sh ${"'" + join(box.runtime, 'statusline.sh') + "'"}`)

    assert.deepEqual(
      readJson(box.configFile).accounts.map((a) => [a.id, a.label, a.configDir]),
      [
        ['personal', 'P', '~/.claude'],
        ['work', 'W', '~/.claude-work'],
        ['work-ent', 'WE', '~/.claude-work-ent'],
      ],
    )
    assert.deepEqual(
      readdirSync(box.runtime).sort(),
      [...RUNTIME_SCRIPTS, 'footer.sh', 'manifest.json', 'statusline.sh'].sort(),
    )
    assert.equal(statSync(join(box.runtime, 'footer.sh')).mode & 0o111, 0o111)

    // one command swapped per settings file; the rest of each file untouched; the shared file written once
    assert.equal(
      readFileSync(personalSettings, 'utf8'),
      beforePersonal.replace(/"command": ".*"/, `"command": ${JSON.stringify(command)}`),
    )
    assert.equal(JSON.parse(readFileSync(workSettings, 'utf8')).statusLine.command, command)
    assert.equal(lstatSync(join(ent.dir, 'settings.json')).isSymbolicLink(), true)
    const manifest = readJson(manifestFile(box.runtime))
    assert.deepEqual(
      manifest.settings.map((s) => [
        s.file,
        s.accounts,
        s.original.command.includes('own line'),
        s.created,
      ]),
      [
        [personalSettings, [personal.key], true, false],
        [workSettings, [work.key, ent.key], true, false],
      ],
    )
    assert.match(manifest.wrapped[personal.key], /own line of personal/)
    assert.equal(manifest.wrapped[ent.key], manifest.wrapped[work.key])
    assert.equal(manifest.version, pluginVersion())
    assert.equal(manifest.herdr, env.FLEET_HERDR_BIN)

    assert.equal(
      tabBarInfo(readFileSync(box.herdrConfig, 'utf8')).marked,
      segmentLine(footerCommand(changes.p)),
    )
    assert.equal(backups.length, 3)
    assert.equal(
      readFileSync(
        backups.find((b) => b.startsWith(personalSettings)),
        'utf8',
      ),
      beforePersonal,
    )
    assert.equal(
      readFileSync(
        backups.find((b) => b.startsWith(box.herdrConfig)),
        'utf8',
      ),
      TOML,
    )
  })

  it('the status line launcher records the session and still shows the line it wrapped', () => {
    const { box, env, work, apply } = machine()
    apply()
    const now = Math.round(Date.now() / 1000)
    const input = {
      session_id: 'sess-w',
      cwd: '/code/a',
      rate_limits: {
        five_hour: { used_percentage: 37, resets_at: now + 3600 },
        seven_day: { used_percentage: 12, resets_at: now + 90 * 3600 },
      },
    }
    // as Claude Code runs it: the session's own environment, here with a PATH that has no node on it
    const res = spawnSync('/bin/sh', ['-c', statusLineCommand(detect({ env }).paths)], {
      input: JSON.stringify(input),
      encoding: 'utf8',
      env: {
        PATH: '/usr/bin:/bin',
        HOME: box.home,
        CLAUDE_CONFIG_DIR: work.dir,
        HERDR_PANE_ID: 'p1',
      },
    })
    assert.equal(res.stderr, '')
    assert.equal(res.stdout.replace(/ {2}\x1b\[90mv[\d.]+\x1b\[0m$/, ''), 'own line of work')
    assert.equal(readSession(box.state, 'sess-w').key, work.key)
    assert.equal(readJson(acctFile(box.state, work.key)).limits.five_hour.used_percentage, 37)

    // and the footer launcher, as Herdr runs it: no environment at all
    const footer = spawnSync('/bin/sh', [join(box.runtime, 'footer.sh'), '--why'], {
      encoding: 'utf8',
      env: { FLEET_HERDR_TIMEOUT_MS: '10000' },
    })
    assert.equal(noLeft(footer.stdout), 'work 5h 37% · wk 12%')
    assert.equal(footer.stderr, 'via=session account=work\n')
  })

  it('a launcher whose node has moved finds another', () => {
    const { box, env, apply } = machine()
    apply()
    const file = join(box.runtime, 'footer.sh')
    writeFileSync(
      file,
      readFileSync(file, 'utf8').replace(`node='${process.execPath}'`, "node='/nonexistent/node'"),
    )
    const res = spawnSync('/bin/sh', [file, '--all'], {
      encoding: 'utf8',
      env: { PATH: `${join(process.execPath, '..')}:/usr/bin:/bin` },
    })
    assert.equal(res.stdout, 'P --  W --  WE --')
    assert.equal(
      spawnSync('/bin/sh', [file], { encoding: 'utf8', env: { PATH: '/nonexistent' } }).status,
      0,
    )
    // with no node on PATH either, one under a version manager's folder in the home dir will do
    const managed = join(box.home, '.nvm', 'versions', 'node', 'v99.0.0', 'bin')
    mkdirSync(managed, { recursive: true })
    symlinkSync(process.execPath, join(managed, 'node'))
    assert.equal(
      spawnSync('/bin/sh', [file, '--all'], {
        encoding: 'utf8',
        env: { PATH: '/nonexistent', HOME: box.home },
      }).stdout,
      'P --  W --  WE --',
    )
  })

  it('applying again writes nothing and keeps what it wrapped the first time', () => {
    const { box, env, personal, apply } = machine()
    const first = readJson(manifestFile(box.runtime)) ?? apply().changes.manifest
    const again = planChanges(detect({ env }).plan, { env })
    assert.deepEqual(again.changes, [])
    applyChanges(again)
    assert.equal(
      readJson(manifestFile(box.runtime)).wrapped[personal.key],
      first.wrapped[personal.key],
    )
    assert.match(readJson(manifestFile(box.runtime)).wrapped[personal.key], /own line of personal/)
  })

  it('the plan decides: labels, default, footer mode, and the segment to replace', () => {
    const { box, env, apply } = machine()
    const plan = detect({ env }).plan
    plan.accounts[1].label = 'T'
    plan.default = 'work'
    plan.footer.show = 'all'
    plan.herdr.replace = 'old-usage'
    const { changes } = apply(plan)
    const config = readJson(box.configFile)
    assert.deepEqual(
      [config.accounts[1].label, config.default, config.footer.show],
      ['T', 'work', 'all'],
    )
    const toml = readFileSync(box.herdrConfig, 'utf8')
    assert.match(toml, /# fleet-usage-replaced: \{ type = "command", command = "exec .*old-usage/)
    assert.equal(tabBarInfo(toml).segments.length, 2)
    assert.match(changes.manifest.herdrConfig.replaced, /old-usage/)
  })

  it('an account taken out of the plan gets its own status line back', () => {
    const { box, env, personal, work, personalSettings, workSettings, apply } = machine()
    const before = readFileSync(personalSettings, 'utf8')
    apply()
    const plan = detect({ env }).plan
    plan.accounts = plan.accounts.filter((a) => a.id !== 'personal')
    plan.default = 'work'
    const { changes } = apply(plan)
    assert.deepEqual(
      changes.changes.map((c) => c.file).sort(),
      [box.configFile, personalSettings].sort(),
    )
    assert.equal(readFileSync(personalSettings, 'utf8'), before)
    assert.equal(
      JSON.parse(readFileSync(workSettings, 'utf8')).statusLine.command,
      statusLineCommand(changes.p),
    )
    const manifest = readJson(manifestFile(box.runtime))
    assert.deepEqual(Object.keys(manifest.wrapped).includes(personal.key), false)
    assert.match(manifest.wrapped[work.key], /own line of work/)
    // the table says so too
    const text = report(withPlan(detect({ env }), plan), planChanges(plan, { env }))
    assert.match(text, /\(personal\)\s+left out\s+~\/\.claude /)
    assert.match(text, /default: work/)
  })

  it('never wraps a collector launcher left by an earlier install somewhere else', () => {
    const { box, env, personal, personalSettings, apply } = machine()
    writeFileSync(
      personalSettings,
      JSON.stringify({
        statusLine: { type: 'command', command: '/bin/sh "/old/place/fleet/usage/statusline.sh"' },
      }),
    )
    const { changes } = apply()
    assert.equal(changes.manifest.wrapped[personal.key], null)
    assert.equal(
      JSON.parse(readFileSync(personalSettings, 'utf8')).statusLine.command,
      statusLineCommand(changes.p),
    )
    remove({ env })
    assert.deepEqual(JSON.parse(readFileSync(personalSettings, 'utf8')), {})
    assert.equal(existsSync(box.runtime), false)
  })

  it('remove puts every file back and deletes the runtime and state', () => {
    const { box, env, ent, personalSettings, workSettings, apply } = machine()
    const before = [personalSettings, workSettings].map((f) => readFileSync(f, 'utf8'))
    const plan = detect({ env }).plan
    plan.herdr.replace = 'old-usage'
    apply(plan)
    writeJson(acctFile(box.state, ent.key), { v: 1, limits: {} })
    const done = remove({ env })
    assert.deepEqual(
      [personalSettings, workSettings].map((f) => readFileSync(f, 'utf8')),
      before,
    )
    assert.equal(readFileSync(box.herdrConfig, 'utf8'), TOML)
    assert.equal(existsSync(box.runtime), false)
    assert.equal(existsSync(box.state), false)
    assert.equal(existsSync(box.configFile), true)
    assert.equal(done.length, 6)
    assert.match(remove({ env, purge: true }).join('\n'), /accounts\.json: deleted/)
    assert.equal(existsSync(box.configFile), false)
  })

  it('an account with no status line gets the default line, and remove takes the key out again', () => {
    const { box, env, personal, personalSettings, apply } = machine()
    writeFileSync(personalSettings, '{\n  "model": "x"\n}\n')
    const { changes } = apply()
    assert.equal(changes.manifest.wrapped[personal.key], null)
    const res = spawnSync('/bin/sh', [join(box.runtime, 'statusline.sh')], {
      input: JSON.stringify({
        session_id: 's1',
        rate_limits: {
          five_hour: { used_percentage: 9, resets_at: Math.round(Date.now() / 1000) + 600 },
        },
      }),
      encoding: 'utf8',
      env: { HOME: box.home },
    })
    assert.equal(noLeft(res.stdout.replace(/ {2}\x1b\[90mv[\d.]+\x1b\[0m$/, '')), 'P 5h 9% · wk --')
    remove({ env })
    assert.equal(readFileSync(personalSettings, 'utf8'), '{\n  "model": "x"\n}\n')
  })

  it('leaves a settings file it cannot parse alone, and says so instead of writing anything', () => {
    const { box, env, personalSettings } = machine()
    writeFileSync(personalSettings, '{ broken')
    const changes = planChanges(detect({ env }).plan, { env })
    assert.equal(changes.problems.length, 1)
    assert.match(changes.problems[0], /settings\.json/)
    const res = spawnSync(process.execPath, [SETUP, 'apply', '--yes'], { encoding: 'utf8', env })
    assert.equal(res.status, 2)
    assert.match(res.stdout, /PROBLEM: .*settings\.json/)
    assert.equal(existsSync(box.configFile), false)
    assert.equal(existsSync(manifestFile(box.runtime)), false)
  })
})

describe('usage setup: command line', () => {
  const run = (env, ...args) =>
    spawnSync(process.execPath, [SETUP, ...args], { encoding: 'utf8', env })

  it('detect writes nothing unless asked to save the plan; apply needs a yes', () => {
    const { box, env } = machine()
    const res = run(env, 'detect')
    assert.equal(res.status, 0)
    assert.match(res.stdout, /What apply would write/)
    assert.deepEqual(readdirSync(box.state), [])
    assert.equal(JSON.parse(run(env, 'detect', '--json').stdout).accounts.length, 3)

    assert.equal(run(env, 'detect', '--save').status, 0)
    const plan = readJson(planFile(box.state))
    plan.accounts[0].label = 'ME'
    writeJson(planFile(box.state), plan)
    const edited = run(env, 'detect').stdout
    assert.match(edited, /"label": "ME"/)
    assert.match(edited, /\n {2}personal {2}ME {5}~\/\.claude /)
    assert.match(edited, /Showing the saved plan/)

    const refused = run(env, 'apply')
    assert.equal(refused.status, 2)
    assert.match(refused.stdout, /Nothing was written/)
    assert.equal(existsSync(box.configFile), false)

    const applied = run(env, 'apply', '--yes')
    assert.equal(applied.status, 0, applied.stdout + applied.stderr)
    assert.match(applied.stdout, /Done\. 4 file\(s\) written/)
    assert.equal(readJson(box.configFile).accounts[0].label, 'ME')
    assert.equal(existsSync(planFile(box.state)), false)
    assert.match(run(env, 'detect').stdout, /Nothing to write/)

    assert.equal(run(env, 'remove').status, 2)
    assert.equal(run(env, 'remove', '--yes').status, 0)
    assert.equal(existsSync(box.runtime), false)
    assert.equal(run(env, 'nonsense').status, 2)
  })

  it('status and doctor say when nothing is set up', () => {
    const { env } = machine()
    assert.match(run(env, 'status').stdout, /not set up/)
    const res = run(env, 'doctor')
    assert.equal(res.status, 1)
    assert.match(res.stdout, /FAIL {2}not set up/)
  })
})

describe('usage setup: doctor and status', () => {
  it('passes on a fresh install and reads the footer back through the launcher', () => {
    const { box, env, work, apply } = machine()
    apply()
    const now = Math.round(Date.now() / 1000)
    spawnSync('/bin/sh', [join(box.runtime, 'statusline.sh')], {
      input: JSON.stringify({
        session_id: 'sess-w',
        rate_limits: { five_hour: { used_percentage: 37, resets_at: now + 3600 } },
      }),
      encoding: 'utf8',
      env: { HOME: box.home, CLAUDE_CONFIG_DIR: work.dir },
    })
    const checks = doctor({ env })
    assert.deepEqual(
      checks.filter((c) => c.ok === false),
      [],
    )
    const text = checks.map((c) => c.what).join('\n')
    assert.match(text, /footer with an empty environment: "work 5h 37%(?: \(\w+\))? · wk --" in \d+ ms/)
    assert.match(
      text,
      /work \(~\/\.claude-work\): W 5h 37%(?: \(\w+\))? · wk --  \(last session seen just now; has 5h\/weekly numbers\)/,
    )
    assert.match(
      text,
      /personal \(~\/\.claude\): P 5h -- · wk --  \(last session seen never; no numbers yet\)/,
    )
    assert.match(text, /sidebar \(optional\): .*\$account and \$usage/)
    box.writeHerdrConfig(
      readFileSync(box.herdrConfig, 'utf8') +
        '\n[ui.sidebar.agents]\nrows = [["agent", "$account"]]\n',
    )
    assert.doesNotMatch(
      doctor({ env })
        .map((c) => c.what)
        .join('\n'),
      /sidebar \(optional\)/,
    )
    assert.match(
      status({ env }).join('\n'),
      /footer now: {3}W 5h 37%(?: \(\w+\))? · wk --    \(account work, found by: session\)\nall accounts: P --  W 37%·--  WE --/,
    )
  })

  it('names what is wrong: a status line changed back, a missing script, a new config dir, managed settings', () => {
    const { box, env, personalSettings, apply } = machine()
    apply()
    writeFileSync(personalSettings, '{ "statusLine": { "type": "command", "command": "mine" } }')
    rmSync(join(box.runtime, 'tokens.mjs'))
    const lab = box.account('lab')
    mkdirSync(join(lab.dir, 'projects'))
    writeFileSync(box.herdrConfig, TOML)
    let text = doctor({ env })
      .map((c) => `${c.ok} ${c.what}`)
      .join('\n')
    assert.match(text, /false runtime files missing .*tokens\.mjs/)
    assert.match(text, /false personal \(~\/\.claude\): its status line does not run the collector/)
    assert.match(text, /false .*config\.toml has no footer segment/)
    assert.match(
      text,
      /null ~\/\.claude-lab looks like a Claude config dir and is not in accounts\.json/,
    )

    writeFileSync(
      env.FLEET_MANAGED_SETTINGS,
      JSON.stringify({ statusLine: { type: 'command', command: 'corp' } }),
    )
    text = doctor({ env })
      .map((c) => `${c.ok} ${c.what}`)
      .join('\n')
    assert.match(text, /null managed settings .* set the status line for every account/)
    assert.doesNotMatch(text, /its status line does not run the collector/)
  })
})

describe('usage setup: SessionStart hook', () => {
  it('stays silent and writes nothing until the footer is set up', () => {
    const { box, env, work } = machine()
    assert.deepEqual(hook({ env: { ...env, CLAUDE_CONFIG_DIR: work.dir } }), [])
    assert.deepEqual(readdirSync(box.state), [])
    assert.equal(spawnSync(process.execPath, [SETUP, 'hook'], { encoding: 'utf8', env }).stdout, '')
  })

  it("notes the session's config dir, and says once a day when it is not one of the accounts", () => {
    const { box, env, work, apply } = machine()
    apply()
    const now = Date.now()
    assert.deepEqual(hook({ env: { ...env, CLAUDE_CONFIG_DIR: work.dir }, now }), [])
    const seen = readJson(seenFile(box.state, work.key))
    assert.deepEqual(
      [seen.configDir, seen.signedIn, seen.org],
      [work.dir, true, readJson(box.configFile).accounts[1].org],
    )

    const lab = box.account('lab')
    const labEnv = { ...env, CLAUDE_CONFIG_DIR: lab.dir }
    const first = hook({ env: labEnv, now })
    assert.equal(first.length, 1)
    assert.match(
      first[0],
      /runs under ~\/\.claude-lab, which is not in the usage footer's accounts\. Run \/fleet:usage setup/,
    )
    assert.deepEqual(hook({ env: labEnv, now: now + HOUR }), [])
    assert.equal(hook({ env: labEnv, now: now + 25 * HOUR }).length, 1)
  })

  it('says when a status line stopped running the collector', () => {
    const { env, personalSettings, apply } = machine()
    apply()
    assert.deepEqual(hook({ env }), [])
    writeFileSync(personalSettings, '{}')
    assert.match(hook({ env })[0], /the status line of personal no longer runs the usage collector/)
  })

  it('marks an account whose login moved to another organisation', () => {
    const { box, env, work, apply } = machine()
    apply()
    const footer = () =>
      spawnSync('/bin/sh', [join(box.runtime, 'footer.sh'), '--all'], { encoding: 'utf8', env: {} })
        .stdout
    assert.equal(footer(), 'P --  W --  WE --')
    box.login(work, {
      type: 'claude_team',
      orgName: 'Other Co',
      email: 'a@other.test',
      orgId: 'bbbbbbbb-0000-0000-0000-000000000009',
    })
    assert.match(
      hook({ env: { ...env, CLAUDE_CONFIG_DIR: work.dir } })[0],
      /work is signed in to a different organisation/,
    )
    assert.equal(footer(), 'P --  W? --  WE --')
  })

  it('reads the login at most once an hour per config dir', () => {
    const { box, env, work, apply } = machine()
    apply()
    const workEnv = { ...env, CLAUDE_CONFIG_DIR: work.dir }
    const now = Date.now()
    assert.deepEqual(hook({ env: workEnv, now }), [])
    box.login(work, {
      type: 'claude_team',
      orgName: 'Other Co',
      email: 'a@other.test',
      orgId: 'bbbbbbbb-0000-0000-0000-000000000009',
    })
    assert.deepEqual(hook({ env: workEnv, now: now + 10 * MIN }), [])
    assert.equal(readJson(seenFile(box.state, work.key)).at, now)
    assert.equal(hook({ env: workEnv, now: now + 61 * MIN }).length, 1)
  })

  it('says nothing about a status line that managed settings pin', () => {
    const { env, personalSettings, apply } = machine()
    apply()
    writeFileSync(personalSettings, '{}')
    writeFileSync(
      env.FLEET_MANAGED_SETTINGS,
      JSON.stringify({ statusLine: { type: 'command', command: 'corp' } }),
    )
    assert.deepEqual(hook({ env }), [])
  })

  it('brings the runtime up to a newer plugin, repairs it, and never downgrades', () => {
    const { box, env, apply } = machine()
    apply()
    const file = manifestFile(box.runtime)
    // an older runtime with a file missing and a node that is gone
    writeJson(file, { ...readJson(file), version: '0.0.1', node: '/nonexistent/node' })
    rmSync(join(box.runtime, 'footer.mjs'))
    hook({ env })
    assert.equal(readJson(file).version, pluginVersion())
    assert.equal(readJson(file).node, process.execPath)
    assert.equal(existsSync(join(box.runtime, 'footer.mjs')), true)
    assert.match(
      readFileSync(join(box.runtime, 'footer.sh'), 'utf8'),
      new RegExp(`node='${process.execPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}'`),
    )

    // a runtime from a newer plugin than this one is left exactly as it is
    writeJson(file, { ...readJson(file), version: '99.0.0' })
    writeFileSync(join(box.runtime, 'footer.mjs'), '// newer')
    rmSync(join(box.runtime, 'tokens.mjs'))
    hook({ env })
    assert.equal(readJson(file).version, '99.0.0')
    assert.equal(readFileSync(join(box.runtime, 'footer.mjs'), 'utf8'), '// newer')
    assert.equal(existsSync(join(box.runtime, 'tokens.mjs')), false)
  })
})

describe('usage setup: small things', () => {
  it('compares versions by their numbers', () => {
    assert.equal(compareVersions('0.3.0', '0.2.9'), 1)
    assert.equal(compareVersions('0.10.0', '0.9.0'), 1)
    assert.equal(compareVersions('1.0', '1.0.0'), 0)
    assert.equal(compareVersions('0.2.0', '0.3.0'), -1)
    assert.equal(compareVersions(undefined, '0.0.1'), -1)
  })

  it('shows what a write changes', () => {
    assert.equal(lineDiff('a\nb\nc\nd\n', 'a\nB\nc\nd\n'), '  a\n- b\n+ B\n  c')
    assert.equal(lineDiff(null, 'x\n'), '+ x')
  })

  it('spells the status line command with $HOME when the runtime is under the home dir', () => {
    assert.equal(
      statusLineCommand({ home: '/h/me', runtime: '/h/me/.local/share/fleet/usage' }),
      OURS,
    )
    assert.equal(
      statusLineCommand({ home: '/h/me', runtime: "/data/it's here/usage" }),
      `/bin/sh '/data/it'\\''s here/usage/statusline.sh'`,
    )
  })
})
