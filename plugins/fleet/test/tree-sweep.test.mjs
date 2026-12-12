import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { before, test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { attachHerdr, configRepos, parseWorktrees, suggest, sweep, table } from '../scripts/tree-sweep.mjs'

const SCRIPT = fileURLToPath(new URL('../scripts/tree-sweep.mjs', import.meta.url))
const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
}
const sh = (cwd, ...args) => {
  const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env: ENV })
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`)
  return r.stdout.trim()
}
const commit = (cwd, file, text, msg = file) => {
  writeFileSync(join(cwd, file), text)
  sh(cwd, 'add', file)
  sh(cwd, 'commit', '-q', '-m', msg)
}

let dir, repo
const byBranch = (rows, b) => rows.find((r) => r.branch === b)

before(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'fleet-sweep-')))
  const origin = join(dir, 'origin.git')
  repo = join(dir, 'repo')
  spawnSync('git', ['init', '-q', '--bare', '-b', 'main', origin], { env: ENV })
  spawnSync('git', ['clone', '-q', origin, repo], { env: ENV })
  sh(repo, 'checkout', '-q', '-b', 'main')
  commit(repo, 'a.txt', 'a\n')
  sh(repo, 'push', '-q', 'origin', 'main')

  // merged: branch at main. ahead: one new commit. dirty: an untracked file. gone: directory deleted.
  sh(repo, 'worktree', 'add', '-q', '-b', 'feat-merged', join(dir, 'repo-merged'))
  sh(repo, 'worktree', 'add', '-q', '-b', 'feat-ahead', join(dir, 'repo-ahead'))
  commit(join(dir, 'repo-ahead'), 'b.txt', 'b\n')
  sh(repo, 'worktree', 'add', '-q', '-b', 'feat-dirty', join(dir, 'repo-dirty'))
  writeFileSync(join(dir, 'repo-dirty', 'wip.txt'), 'wip\n')
  sh(repo, 'worktree', 'add', '-q', '-b', 'feat-gone', join(dir, 'repo-gone'))
  rmSync(join(dir, 'repo-gone'), { recursive: true, force: true })
  sh(repo, 'worktree', 'add', '-q', '--detach', join(dir, 'repo-detached'))

  // squash: the branch's change lands on main as a different commit.
  sh(repo, 'worktree', 'add', '-q', '-b', 'feat-squash', join(dir, 'repo-squash'))
  commit(join(dir, 'repo-squash'), 'c.txt', 'c\n')
  commit(repo, 'c.txt', 'c\n', 'squash of feat-squash')
  sh(repo, 'push', '-q', 'origin', 'main')
})

test('parseWorktrees reads porcelain blocks', () => {
  const t = parseWorktrees('worktree /r\nHEAD abc\nbranch refs/heads/main\n\nworktree /x\nHEAD def\ndetached\nprunable gitdir file points to non-existent location\n')
  assert.deepEqual(t.map((x) => [x.path, x.branch, x.detached, x.prunable]), [
    ['/r', 'main', false, false],
    ['/x', null, true, true],
  ])
})

test('sweep: git columns and suggestions on fixture repos, without Herdr', () => {
  const { repos, rows } = sweep({ paths: [join(dir, 'repo-ahead')], herdr: false })
  assert.deepEqual(repos, [repo])
  assert.equal(rows.length, 7)
  assert.ok(rows.every((r) => r.base === 'origin/main'))

  const main = rows.find((r) => r.main)
  assert.deepEqual([main.branch, main.suggestion], ['main', 'keep'])
  const merged = byBranch(rows, 'feat-merged')
  assert.deepEqual([merged.dirty, merged.ahead, merged.merged, merged.suggestion], [0, 0, 'yes', 'remove'])
  assert.match(merged.last, /^\d{4}-\d{2}-\d{2}$/)
  const ahead = byBranch(rows, 'feat-ahead')
  assert.deepEqual([ahead.ahead, ahead.merged, ahead.suggestion], [1, 'no', 'decide'])
  const dirty = byBranch(rows, 'feat-dirty')
  assert.deepEqual([dirty.dirty, dirty.suggestion], [1, 'decide'])
  const gone = byBranch(rows, 'feat-gone')
  assert.deepEqual([gone.exists, gone.suggestion], [false, 'remove'])
  const squash = byBranch(rows, 'feat-squash')
  assert.deepEqual([squash.ahead, squash.merged, squash.suggestion], [1, 'squash', 'remove'])
  const detached = byBranch(rows, '(detached)')
  assert.deepEqual([detached.merged, detached.suggestion], ['yes', 'remove'])

  assert.ok(rows.every((r) => r.workspace === undefined && r.agents === undefined))
  const md = table(rows)
  assert.match(md, /^\| Repo \| Tree \|/)
  assert.match(md, /feat-ahead \| 0 \| 1 \| no \| [\d-]+ \| - \| - \| \*\*decide\*\*/)
})

test('Herdr: workspace and agents attach to the deepest tree; a working agent keeps a merged tree', () => {
  const rows = [
    { tree: '/p/repo', main: true, exists: true },
    { tree: '/p/repo-x', exists: true, dirty: 0, ahead: 0, merged: 'yes' },
    { tree: '/p/repo/.claude/worktrees/y', exists: true, dirty: 0, ahead: 0, merged: 'yes' },
  ]
  attachHerdr(rows, {
    workspaces: new Map([['/p/repo-x', 'w9']]),
    agents: [
      { name: 'x', status: 'working', cwd: '/p/repo-x/src' },
      { name: 'y', status: 'idle', cwd: '/p/repo/.claude/worktrees/y' },
      { name: 'elsewhere', status: 'idle', cwd: '/q' },
    ],
  })
  assert.deepEqual(rows.map((r) => r.agents.map((a) => a.name)), [[], ['x'], ['y']])
  assert.deepEqual(rows.map((r) => r.workspace), [null, 'w9', null])
  assert.equal(suggest(rows[1])[0], 'keep')
  assert.equal(suggest(rows[2])[0], 'keep')
  assert.deepEqual(suggest({ tree: '/t', exists: true, dirty: 0, merged: 'yes', workspace: 'w1', agents: [] }), [
    'decide',
    'merged, workspace still open',
  ])
})

test('temp-folder trees: remove when merged, decide when not', () => {
  assert.equal(suggest({ exists: true, temp: true, dirty: 0, merged: 'yes' })[0], 'remove')
  assert.equal(suggest({ exists: true, temp: true, dirty: 0, merged: 'no', ahead: 3 })[0], 'decide')
})

test('configRepos: sweep.repos resolved against the repo root; bad config is ignored', () => {
  const root = join(dir, 'cfg')
  mkdirSync(root)
  writeFileSync(join(root, 'fleet.config.json'), JSON.stringify({ sweep: { repos: ['../other', '/abs/x', 3] } }))
  assert.deepEqual(configRepos(root), [join(dir, 'other'), '/abs/x'])
  writeFileSync(join(root, 'fleet.config.json'), '{nope')
  assert.deepEqual(configRepos(root), [])
})

test('CLI: --json --no-herdr, and a non-repo path is reported, not fatal', () => {
  const r = spawnSync(process.execPath, [SCRIPT, repo, join(dir, 'cfg'), '--json', '--no-herdr'], { encoding: 'utf8', env: ENV })
  assert.equal(r.status, 0, r.stderr)
  const out = JSON.parse(r.stdout)
  assert.equal(out.rows.length, 7)
  assert.deepEqual(out.missing, [join(dir, 'cfg')])
})
