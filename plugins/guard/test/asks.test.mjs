import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

import { commandAsk, decide, mcpAsk, segments } from '../secret-guard/pretooluse.mjs'

const HOOK = fileURLToPath(new URL('../secret-guard/pretooluse.mjs', import.meta.url))
/** A fake gh read: every PR has this base. */
const base = (b) => () => `${b}\t12\tFix it\thttps://github.com/o/r/pull/12`

describe('the guard asks only before a merge into main and a repo delete or visibility change (#440)', () => {
  const ASK = [
    'gh pr merge 12 --squash',
    'gh pr merge',
    'agent-gh pr merge --auto -R o/r 5',
    '/opt/homebrew/bin/gh pr merge 12',
    'GH_PAGER= gh pr merge 12 --squash --delete-branch',
    'git push && gh pr merge 12',
    'secret run -- gh pr merge 12',
    'gh api -X PUT repos/o/r/pulls/12/merge',
    'gh api --method=PUT /repos/{owner}/{repo}/pulls/12/merge -f merge_method=squash',
    `gh api graphql -f query='mutation { mergePullRequest(input: {pullRequestId: "PR_x"}) { clientMutationId } }'`,
    'gh repo delete o/r --yes',
    'gh repo edit o/r --visibility public --accept-visibility-change-consequences',
    'gh repo edit --visibility=private',
  ]
  for (const c of ASK) it(`asks: ${c}`, () => assert.match(commandAsk(c, { read: base('main') }) ?? '', /^guard: /))

  const PASS = [
    'gh pr create --base main --fill',
    'gh pr view 12',
    'gh pr merge 12 --disable-auto',
    'gh api repos/o/r/pulls/12/merge',
    'gh api repos/o/r/pulls/12',
    'gh repo edit --description "new words"',
    'git commit -m "gh pr merge 12 then gh repo delete o/r"',
    `echo 'gh repo delete o/r'`,
    'grep -rn "gh pr merge" docs # gh repo delete',
    'agent-gh git push origin feat-x',
    'git push --force origin main',
    'doppler run --config prd -- pulumi up',
    'rm -rf /',
  ]
  for (const c of PASS) it(`passes: ${c}`, () => assert.equal(commandAsk(c, { read: base('main') }), null))

  it('a merge into another base passes silently; an unreadable base asks', () => {
    assert.equal(commandAsk('gh pr merge 12', { read: base('dev') }), null)
    assert.match(commandAsk('gh pr merge 12', { read: () => null }), /couldn't read its base/)
  })

  it('reads the base from the PR the command names, with its --repo', () => {
    const calls = []
    commandAsk('gh pr merge 5 -R o/r --squash', { read: (a) => (calls.push(a), base('main')()) })
    assert.deepEqual(calls[0].slice(0, 5), ['pr', 'view', '5', '--repo', 'o/r'])
  })

  it('a GitHub MCP merge into main asks', () => {
    assert.match(mcpAsk('mcp__github__merge_pull_request', { owner: 'o', repo: 'r', pullNumber: 12 }, { read: base('main') }), /^guard: merge/)
    assert.equal(mcpAsk('mcp__github__merge_pull_request', { owner: 'o', repo: 'r', pullNumber: 12 }, { read: base('dev') }), null)
    assert.equal(mcpAsk('mcp__github__get_pull_request', { owner: 'o', repo: 'r', pullNumber: 12 }, { read: base('main') }), null)
  })

  it('splits on shell separators but keeps quoted text whole', () => {
    assert.deepEqual(segments(`a 'b c' && d "e;f" | g $(h i)`), [['a', 'b c'], ['d', 'e;f'], ['g'], ['h', 'i']])
  })

  it('drops redirections and their targets, so a target is never an argument (#564)', () => {
    assert.deepEqual(segments('a 2>/dev/null b'), [['a', 'b']])
    assert.deepEqual(segments('a >out 2>&1 b'), [['a', 'b']])
    assert.deepEqual(segments('a &> log b && c >> "x y" d'), [['a', 'b'], ['c', 'd']])
    assert.deepEqual(segments('a 1>&2 b >&- c >| f d'), [['a', 'b', 'c', 'd']])
    assert.deepEqual(segments("a <in b <<'EOF'"), [['a', 'b']])
    assert.deepEqual(segments('a <(b c) d'), [['a'], ['b', 'c'], ['d']])
    assert.deepEqual(segments('a x>y b'), [['a', 'x', 'b']])
  })

  it('a help call merges nothing and passes; a redirection is not the PR (#564)', () => {
    for (const c of ['gh pr merge --help 2>/dev/null | grep -E "subject|--body" | head -3', 'gh pr merge -h', 'gh repo delete --help', 'agent-gh pr merge 12 --help'])
      assert.equal(commandAsk(c, { read: base('main') }), null, c)
    const calls = []
    assert.match(commandAsk('gh pr merge 12 --squash 2>/dev/null', { read: (a) => (calls.push(a), base('main')()) }) ?? '', /^guard: merge #12/)
    assert.equal(calls[0][2], '12')
    assert.match(commandAsk('gh pr merge 2>&1', { read: () => null }) ?? '', /^guard: merge this branch's PR\?/)
  })

  it('answers ask for Claude Code and never deny or allow; Codex gets the ask as a block that sends it to the person', () => {
    const event = { tool_name: 'Bash', tool_input: { command: 'gh repo delete o/r --yes' } }
    assert.equal(decide(event, { read: base('main') }).hookSpecificOutput.permissionDecision, 'ask')
    const codex = decide({ tool_name: 'exec_command', tool_input: { cmd: ['zsh', '-lc', 'gh repo delete o/r'] } }, { harness: 'codex' })
    assert.match(codex.hookSpecificOutput.permissionDecisionReason, /^guard: delete[\s\S]*Codex has no yes\/no prompt/)
    for (const t of ['Read', 'Write', 'Edit', 'mcp__cloudflare__workers_list']) assert.equal(decide({ tool_name: t, tool_input: {} }), null)
  })

  it('runs as a hook: reads the base with gh (a fake on PATH), prints the ask; bad input passes', () => {
    const bin = mkdtempSync(join(tmpdir(), 'guard-gh-'))
    writeFileSync(join(bin, 'gh'), `#!/bin/sh\nprintf 'main\\t7\\tShip\\thttps://x/7\\n'\n`)
    chmodSync(join(bin, 'gh'), 0o755)
    const run = (input) =>
      spawnSync(process.execPath, [HOOK], { input, encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } })
    const r = run(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'gh pr merge 7 --squash' }, cwd: bin }))
    assert.equal(r.status, 0)
    const h = JSON.parse(r.stdout).hookSpecificOutput
    assert.equal(h.permissionDecision, 'ask')
    assert.match(h.permissionDecisionReason, /#7 "Ship".*into main/)
    const bad = run('not json')
    assert.equal(bad.status, 0)
    assert.equal(bad.stdout, '')
  })
})
