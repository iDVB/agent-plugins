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
function setup() {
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
  git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'init')
  const log = join(root, 'herdr.log')
  writeFileSync(
    join(stubs, 'herdr'),
    `#!/bin/sh
printf '%s\\n' "$*" >> '${log}'
case "$1 $2" in
  "worktree open") echo '{"result":{"workspace":{"workspace_id":"w1"},"root_pane":{"pane_id":"w1:p1"},"already_open":false}}' ;;
  "pane get") echo '{"result":{"pane":{}}}' ;;
  "pane read") echo '% ' ;;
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
      env: { ...process.env, PATH: `${stubs}:${process.env.PATH}`, HOME: home, HERDR_PANE_ID: '', FLEET_ROLE: '', FLEET_COORDINATOR: '' },
    })
  return { root, repo, run, calls: () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []) }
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

  it('an unbound tree starts claude as before, with no loadout flags or token', () => {
    const t = setup()
    const r = t.run('plain')
    assert.equal(r.status, 0, r.stderr)
    const start = t.calls().find((c) => c.startsWith('agent start'))
    assert.equal(start, 'agent start feat-plain --kind claude --pane w1:p1 -- --name feat-plain')
    assert.ok(!t.calls().some((c) => c.startsWith('pane report-metadata')))
  })

  it('refuses a malformed loadout name and flags the loadout owns', () => {
    const t = setup()
    assert.notEqual(t.run('x', '--loadout', 'Bad Name').status, 0)
    const r = t.run('owned', '--loadout', 'base', '--', '--settings', '{}')
    assert.notEqual(r.status, 0)
    assert.match(r.stderr, /--settings: the tree's loadout sets this/)
  })
})
