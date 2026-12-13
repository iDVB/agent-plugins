import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

const HERDR_WT = fileURLToPath(new URL('../bin/herdr-wt', import.meta.url))
const hasZsh = spawnSync('zsh', ['-c', 'true']).status === 0 && spawnSync('jq', ['--version']).status === 0

/** A temp repo plus a stub `herdr` that logs each call; agents are never started (--no-agent). */
function setup() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'herdr-wt-br-')))
  const repo = join(root, 'repo')
  const stubs = join(root, 'stubs')
  mkdirSync(repo, { recursive: true })
  mkdirSync(stubs)
  const git = (...a) => {
    const r = spawnSync('git', a, { cwd: repo, encoding: 'utf8' })
    assert.equal(r.status, 0, `git ${a.join(' ')}: ${r.stderr}`)
    return r.stdout.trim()
  }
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
  "worktree list") echo '{"result":{"worktrees":[]}}' ;;
  "pane get") echo '{"result":{"pane":{}}}' ;;
  *) echo '{}' ;;
esac
`,
  )
  chmodSync(join(stubs, 'herdr'), 0o755)
  const run = (...args) =>
    spawnSync('zsh', [HERDR_WT, ...args], {
      cwd: repo,
      encoding: 'utf8',
      env: { ...process.env, PATH: `${stubs}:${process.env.PATH}`, HERDR_PANE_ID: '', FLEET_ROLE: '', FLEET_COORDINATOR: '' },
    })
  const head = (dir) => spawnSync('git', ['symbolic-ref', '--short', 'HEAD'], { cwd: dir, encoding: 'utf8' }).stdout.trim()
  const opened = () =>
    (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []).filter((c) => c.startsWith('worktree open'))
  return { root, repo, git, run, head, opened }
}

describe('herdr-wt branch names (#213)', { skip: !hasZsh && 'needs zsh and jq' }, () => {
  it('a bare name with no branch creates <prefix><name>', () => {
    const t = setup()
    const r = t.run('x', '--no-agent')
    assert.equal(r.status, 0, r.stderr)
    assert.equal(r.stdout.trim(), join(t.root, 'repo-x'))
    assert.equal(t.head(join(t.root, 'repo-x')), 'feat-x')
    assert.match(t.opened()[0], /--label feat-x/)
  })

  it('a full name with the configured prefix is not prefixed twice', () => {
    const t = setup()
    const r = t.run('feat-y', '--no-agent')
    assert.equal(r.status, 0, r.stderr)
    assert.equal(t.head(join(t.root, 'repo-y')), 'feat-y')
  })

  it('reuses one existing branch with another prefix', () => {
    const t = setup()
    t.git('branch', 'rc-z')
    const r = t.run('z', '--no-agent')
    assert.equal(r.status, 0, r.stderr)
    assert.equal(t.head(join(t.root, 'repo-z')), 'rc-z')
    assert.match(r.stderr, /reusing existing branch rc-z/)
    assert.match(t.opened()[0], /--label rc-z/)
    assert.equal(t.git('branch', '--list', 'feat-z'), '')
  })

  it('accepts a full branch name with another prefix', () => {
    const t = setup()
    t.git('branch', 'rc-w')
    const r = t.run('rc-w', '--no-agent')
    assert.equal(r.status, 0, r.stderr)
    assert.equal(t.head(join(t.root, 'repo-w')), 'rc-w')
  })

  it('reuses a branch that exists only on origin, with tracking', () => {
    const t = setup()
    t.git('remote', 'add', 'origin', join(t.root, 'nowhere.git'))
    t.git('update-ref', 'refs/remotes/origin/rc-q', 'HEAD')
    const r = t.run('q', '--no-agent')
    assert.equal(r.status, 0, r.stderr)
    const wt = join(t.root, 'repo-q')
    assert.equal(t.head(wt), 'rc-q')
    assert.equal(spawnSync('git', ['rev-parse', '--abbrev-ref', '@{u}'], { cwd: wt, encoding: 'utf8' }).stdout.trim(), 'origin/rc-q')
  })

  it('prefers <prefix><name> over other prefixes', () => {
    const t = setup()
    t.git('branch', 'rc-u')
    t.git('branch', 'feat-u')
    const r = t.run('u', '--no-agent')
    assert.equal(r.status, 0, r.stderr)
    assert.equal(t.head(join(t.root, 'repo-u')), 'feat-u')
  })

  it('refuses a name that matches several other-prefix branches', () => {
    const t = setup()
    t.git('branch', 'rc-v')
    t.git('branch', 'hotfix-v')
    const r = t.run('v', '--no-agent')
    assert.notEqual(r.status, 0)
    assert.match(r.stderr, /matches several branches \(hotfix-v, rc-v\); pass the full branch name/)
    assert.ok(!existsSync(join(t.root, 'repo-v')))
  })

  it('does not match a longer name that merely ends with <name>', () => {
    const t = setup()
    t.git('branch', 'rc-big-s')
    const r = t.run('s', '--no-agent')
    assert.equal(r.status, 0, r.stderr)
    assert.equal(t.head(join(t.root, 'repo-s')), 'feat-s')
  })

  it('reuses the worktree a branch is already checked out in', () => {
    const t = setup()
    const other = join(t.root, 'elsewhere')
    t.git('worktree', 'add', '-q', '-b', 'feat-p', other)
    const r = t.run('p', '--no-agent')
    assert.equal(r.status, 0, r.stderr)
    assert.equal(r.stdout.trim(), other)
    assert.ok(!existsSync(join(t.root, 'repo-p')))
  })

  it('rm removes the branch the tree is on', () => {
    const t = setup()
    t.git('branch', 'rc-m')
    assert.equal(t.run('m', '--no-agent').status, 0)
    const r = t.run('rm', 'm', '--yes')
    assert.equal(r.status, 0, r.stderr)
    assert.ok(!existsSync(join(t.root, 'repo-m')))
    assert.equal(t.git('branch', '--list', 'rc-m'), '')
    assert.match(r.stderr, /deleted local branch rc-m/)
  })
})
