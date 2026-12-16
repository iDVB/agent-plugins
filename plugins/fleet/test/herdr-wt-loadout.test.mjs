import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

const HERDR_WT = fileURLToPath(new URL('../bin/herdr-wt', import.meta.url))
const hasZsh = spawnSync('zsh', ['-c', 'true']).status === 0 && spawnSync('jq', ['--version']).status === 0

/** A temp repo plus stub `herdr` (logs each call) and `claude` (version + a /context init event). */
function setup({ repoConfig = null, strayInput = false, slowStart = null } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'herdr-wt-'))
  const repo = join(root, 'repo')
  const stubs = join(root, 'stubs')
  const home = join(root, 'home')
  mkdirSync(repo, { recursive: true })
  mkdirSync(stubs)
  mkdirSync(home)
  const git = (...a) => assert.equal(spawnSync('git', a, { cwd: repo }).status, 0, `git ${a.join(' ')}`)
  git('init', '-q', '-b', 'main')
  writeFileSync(join(repo, 'README.md'), 'x\n')
  git('add', 'README.md')
  if (repoConfig) {
    writeFileSync(join(repo, 'fleet.config.json'), JSON.stringify(repoConfig))
    git('add', 'fleet.config.json')
  }
  git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'init')
  const log = join(root, 'herdr.log')
  writeFileSync(
    join(stubs, 'herdr'),
    `#!/bin/sh
printf '%s\\n' "$*" >> '${log}'
case "$1 $2" in
  "worktree open") echo '{"result":{"workspace":{"workspace_id":"w1"},"root_pane":{"pane_id":"w1:p1"},"already_open":false}}' ;;
  "pane get") echo '{"result":{"pane":{"workspace_id":"w1"}}}' ;;
  "agent start") if [ -n '${slowStart ?? ''}' ]; then echo 'error: timed out waiting for agent startup' >&2; exit 1; fi; echo '{}' ;;
  "agent list") if [ '${slowStart ?? ''}' = up ] && grep -q '^agent start' '${log}'; then echo '{"result":{"agents":[{"pane_id":"w1:p1"}]}}'; else echo '{"result":{"agents":[]}}'; fi ;;
  "pane read") if [ -n '${strayInput ? 1 : ''}' ] && ! grep -q 'send-keys' '${log}'; then echo '% d'; else echo '% '; fi ;;
  *) echo '{}' ;;
esac
`,
  )
  const init = JSON.stringify({ type: 'system', subtype: 'init', claude_code_version: '9.9.9', tools: ['Bash', 'Read', 'Workflow'], skills: ['loop'], plugins: [{ name: 'fleet', source: 'fleet@market' }, { name: 'guard', source: 'guard@market' }], mcp_servers: [] })
  writeFileSync(
    join(stubs, 'claude'),
    `#!/bin/sh
[ "$1" = "--version" ] && { echo "9.9.9 (Claude Code)"; exit 0; }
echo '${init}'
`,
  )
  chmodSync(join(stubs, 'herdr'), 0o755)
  chmodSync(join(stubs, 'claude'), 0o755)
  const run = (...args) =>
    spawnSync('zsh', [HERDR_WT, ...args], {
      cwd: repo,
      encoding: 'utf8',
      env: { ...process.env, PATH: `${stubs}:${process.env.PATH}`, HOME: home, XDG_STATE_HOME: '', HERDR_PANE_ID: '', FLEET_ROLE: '', FLEET_COORDINATOR: '' },
    })
  const seats = () => (existsSync(join(home, '.local', 'state', 'fleet', 'seats.json')) ? JSON.parse(readFileSync(join(home, '.local', 'state', 'fleet', 'seats.json'), 'utf8')) : {})
  return { root, repo, run, seats, calls: () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []) }
}

describe('herdr-wt --loadout', { skip: !hasZsh && 'needs zsh and jq' }, () => {
  it('binds the tree, starts claude on the compiled loadout and reports the pane token', () => {
    const t = setup()
    const r = t.run('demo', '--loadout', 'base+browser', '--', '--model', 'm1')
    assert.equal(r.status, 0, r.stderr)
    const wt = join(t.root, 'repo-demo')
    assert.deepEqual(JSON.parse(readFileSync(join(wt, '.fleet', 'loadout.json'), 'utf8')), { use: 'base+browser' })
    const start = t.calls().find((c) => c.startsWith('agent start'))
    assert.match(start, /^agent start feat-demo --kind claude --pane w1:p1 -- --settings \{"env":\{"FLEET_LOADOUT":"base\+browser"/)
    assert.match(start, /"FLEET_AGENT_NAME":"feat-demo"/)
    assert.match(start, / --chrome --name feat-demo --model m1$/)
    assert.ok(t.calls().includes('pane report-metadata w1:p1 --source fleet-loadout --token loadout=base+browser'))
    assert.match(r.stderr, /started on loadout base\+browser/)
  })

  it("Herdr's startup timeout with the agent up still records the loadout token (#466)", () => {
    const t = setup({ slowStart: 'up' })
    const r = t.run('demo', '--loadout', 'base', '--', '--model', 'm1')
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stderr, /Herdr timed out waiting, but agent 'feat-demo' is up in w1:p1/)
    assert.ok(t.calls().includes('pane report-metadata w1:p1 --source fleet-loadout --token loadout=base'))
  })

  it('an unbound tree starts its first claude agent on coordinator without binding the tree (#350)', () => {
    const t = setup()
    const r = t.run('plain')
    assert.equal(r.status, 0, r.stderr)
    assert.ok(!existsSync(join(t.root, 'repo-plain', '.fleet', 'loadout.json')), 'the tree stays unbound')
    const start = t.calls().find((c) => c.startsWith('agent start'))
    assert.match(start, /^agent start feat-plain --kind claude --pane w1:p1 -- --settings \{"env":\{"[A-Z_]+":"coordinator"/)
    assert.match(start, / --name feat-plain$/)
    assert.ok(t.calls().includes('pane report-metadata w1:p1 --source fleet-loadout --token loadout=coordinator'))
    assert.match(r.stderr, /started on loadout coordinator/)
  })

  it("an unbound tree starts on the repo's roles.coordinator (compiled by role, not by name)", () => {
    const t = setup({ repoConfig: { loadouts: { roles: { coordinator: 'base+browser' } } } })
    const r = t.run('roled')
    assert.equal(r.status, 0, r.stderr)
    assert.ok(!existsSync(join(t.root, 'repo-roled', '.fleet', 'loadout.json')), 'the tree stays unbound')
    assert.ok(t.calls().includes('pane report-metadata w1:p1 --source fleet-loadout --token loadout=base+browser'))
  })

  it('the first claude agent claims the workspace coordinator seat: by role unbound, by loadout when bound', () => {
    const t = setup()
    assert.equal(t.run('seat').status, 0)
    let seat = t.seats().w1
    assert.equal(seat.pane, 'w1:p1')
    assert.equal(seat.name, undefined, 'no name in the seat (#445)')
    assert.deepEqual(seat.flags, ['--role', 'coordinator'])
    const b = setup()
    assert.equal(b.run('bound', '--loadout', 'base+browser').status, 0)
    seat = b.seats().w1
    assert.deepEqual(seat.flags, ['--loadout', 'base+browser'])
    const c = setup()
    assert.equal(c.run('cx', '--kind', 'codex').status, 0)
    assert.deepEqual(c.seats(), {}, 'a codex tree claims no seat')
  })

  it('opens the workspace without focus and clears stray input on the prompt before typing', () => {
    const t = setup({ strayInput: true })
    const r = t.run('stray')
    assert.equal(r.status, 0, r.stderr)
    const calls = t.calls()
    assert.match(calls.find((c) => c.startsWith('worktree open')), / --no-focus$/)
    assert.ok(!calls.some((c) => / --focus\b/.test(c)))
    assert.ok(calls.includes('pane send-keys w1:p1 ctrl+u'), calls.join('\n'))
  })

  it('an explicit --loadout wins over the coordinator default', () => {
    const t = setup()
    const r = t.run('lean', '--loadout', 'base')
    assert.equal(r.status, 0, r.stderr)
    assert.ok(t.calls().includes('pane report-metadata w1:p1 --source fleet-loadout --token loadout=base'))
  })

  it('an unbound tree whose caller passes --settings starts plain, without the default loadout', () => {
    const t = setup()
    const r = t.run('own', '--', '--settings', '{}')
    assert.equal(r.status, 0, r.stderr)
    const start = t.calls().find((c) => c.startsWith('agent start'))
    assert.equal(start, 'agent start feat-own --kind claude --pane w1:p1 -- --name feat-own --settings {}')
    assert.ok(!t.calls().some((c) => c.startsWith('pane report-metadata')))
    assert.match(r.stderr, /--settings passed: starting without the default coordinator loadout/)
  })

  it('a codex tree gets no loadout and no plugin step', () => {
    const t = setup()
    const r = t.run('cx', '--kind', 'codex')
    assert.equal(r.status, 0, r.stderr)
    assert.equal(t.calls().find((c) => c.startsWith('agent start')), 'agent start feat-cx --kind codex --pane w1:p1')
    assert.doesNotMatch(r.stderr, /plugins:/)
  })

  it('refuses a malformed loadout name and flags the loadout owns', () => {
    const t = setup()
    assert.notEqual(t.run('x', '--loadout', 'Bad Name').status, 0)
    const r = t.run('owned', '--loadout', 'base', '--', '--settings', '{}')
    assert.notEqual(r.status, 0)
    assert.match(r.stderr, /--settings: the tree's loadout sets this/)
  })
})
