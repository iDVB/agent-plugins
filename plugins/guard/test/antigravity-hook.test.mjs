import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

import { MATCHER, PASS, fromClaude, handle, toToolCall } from '../scripts/antigravity-hook.mjs'

// guard on the Antigravity CLI (agy): the adapter maps its tool calls to Claude's shape, runs the same
// pretooluse.mjs, and maps the answer back.
const GUARD = fileURLToPath(new URL('..', import.meta.url))
const CWD = join(GUARD, '..', '..')
const TOKEN = `ghp_${'A1b2C3d4'.repeat(5)}` // a fake GitHub token shape
const pre = (name, args) =>
  handle('pre', { toolCall: { id: 't1', name, args }, cwd: CWD }, process.env)

describe('antigravity adapter: tool mapping', () => {
  it('maps the shell and file tools to the Claude shapes', () => {
    assert.deepEqual(
      toToolCall({ toolCall: { name: 'run_command', args: { CommandLine: 'ls' } } }),
      { toolName: 'Bash', toolInput: { command: 'ls' } },
    )
    assert.deepEqual(
      toToolCall({
        toolCall: { name: 'write_to_file', args: { TargetFile: '/a', CodeContent: 'x' } },
      }),
      {
        toolName: 'Write',
        toolInput: { file_path: '/a', content: 'x' },
      },
    )
    const edit = toToolCall({
      toolCall: {
        name: 'multi_replace_file_content',
        args: {
          TargetFile: '/a',
          ReplacementChunks: [{ ReplacementContent: 'one' }, { ReplacementContent: 'two' }],
        },
      },
    })
    assert.deepEqual(edit, {
      toolName: 'Edit',
      toolInput: { file_path: '/a', new_string: 'one\ntwo' },
    })
    assert.equal(
      toToolCall({ toolCall: { name: 'view_file', args: { AbsolutePath: '/a' } } }).toolName,
      'Read',
    )
    assert.equal(
      toToolCall({ toolCall: { name: 'mcp_github_merge_pull_request', args: {} } }).toolName,
      'mcp__github_merge_pull_request',
    )
  })

  it('hooks.json registers the adapter for every mapped tool, with relative paths', () => {
    const hooks = JSON.parse(readFileSync(join(GUARD, 'hooks.json'), 'utf8'))
    const group = hooks['guard-secret-agent'].PreToolUse[0]
    assert.equal(group.matcher, MATCHER)
    assert.equal(group.hooks[0].command, 'node ./scripts/antigravity-hook.mjs pre')
    assert.equal(
      hooks['guard-session'].SessionStart[0].command,
      'node ./scripts/antigravity-hook.mjs session',
    )
  })
})

describe('antigravity adapter: decisions', () => {
  it('denies a value-printing command with the guard reason', () => {
    const out = pre('run_command', { CommandLine: 'doppler secrets --project global --config dev' })
    assert.equal(out.decision, 'deny')
    assert.match(out.reason, /secret-guard/)
  })

  it('rewrites a command that can print a secret through overwrite.CommandLine, never allow', () => {
    const out = pre('run_command', {
      CommandLine: 'doppler secrets --only-names --project global --config dev',
    })
    assert.equal(out.decision, 'ask')
    assert.match(out.overwrite.CommandLine, /__SECRET_GUARD__/)
  })

  it('keeps an ask as force_ask (every time, ignoring Always Allow)', () => {
    const out = pre('run_command', { CommandLine: 'gh workflow run canary.yml' })
    assert.equal(out.decision, 'force_ask')
    assert.match(out.reason, /agent-guard/)
  })

  it('answers ask for no objection: Antigravity reads {} as a deny', () => {
    assert.deepEqual(pre('run_command', { CommandLine: 'git status' }), PASS)
    assert.deepEqual(fromClaude({}, 'Bash'), { decision: 'ask' })
  })

  it('checks file writes and reads', () => {
    assert.equal(
      pre('write_to_file', { TargetFile: join(CWD, '.claude', 'settings.json'), CodeContent: '{}' })
        .decision,
      'deny',
    )
    assert.equal(
      pre('replace_file_content', {
        TargetFile: join(CWD, 'x.md'),
        ReplacementChunks: [{ ReplacementContent: TOKEN }],
      }).decision,
      'deny',
    )
    assert.equal(
      pre('view_file', { AbsolutePath: join(process.env.HOME ?? '/home/x', '.aws', 'credentials') })
        .decision,
      'deny',
    )
    assert.deepEqual(pre('view_file', { AbsolutePath: join(CWD, 'README.md') }), PASS)
  })

  it('fails closed on its own errors (unreadable input, a broken guard answer)', () => {
    const script = join(GUARD, 'scripts', 'antigravity-hook.mjs')
    const out = JSON.parse(
      execFileSync(process.execPath, [script, 'pre'], {
        input: 'not json',
        encoding: 'utf8',
        cwd: GUARD,
      }),
    )
    assert.equal(out.decision, 'deny')
    assert.throws(() =>
      handle(
        'pre',
        { toolCall: { name: 'run_command', args: { CommandLine: 'ls' } } },
        {},
        { runPre: () => 'not json' },
      ),
    )
  })
})

describe('antigravity adapter: session start', () => {
  it('injects the self-test output and the Doppler hint as a system message', () => {
    const out = handle('session', { cwd: CWD }, process.env, {
      runSelftest: () => 'SELFTEST FAILED',
    })
    const text = out.injectSteps[0].systemMessage.systemMessage
    assert.match(text, /SELFTEST FAILED/)
  })

  it('says nothing when the self-test passes and there is no doppler.yaml', () => {
    assert.deepEqual(handle('session', { cwd: '/' }, {}, { runSelftest: () => '' }), {})
  })
})

describe('antigravity adapter: Cloudflare MCP guard (#196)', () => {
  const cfDeny = JSON.stringify({
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'cloudflare-mcp-guard: no' },
  })
  const run = (name, runCloudflare, runPre = () => '') =>
    handle('pre', { toolCall: { name, args: {} }, cwd: CWD }, process.env, { runCloudflare, runPre })

  it('runs the Cloudflare guard on a Cloudflare MCP tool, and its deny wins', () => {
    const seen = []
    const out = run('mcp_cloudflare-observability_workers_list', (event) => (seen.push(event.tool_name), cfDeny))
    assert.deepEqual(out, { decision: 'deny', reason: 'cloudflare-mcp-guard: no' })
    assert.deepEqual(seen, ['mcp__cloudflare-observability_workers_list'])
  })

  it('falls through to the secret and agent guard when the Cloudflare guard has no objection', () => {
    assert.deepEqual(run('mcp_cloudflare-observability_workers_list', () => '', () => ''), PASS)
    assert.equal(run('mcp_cloudflare-observability_workers_list', () => '', () => cfDeny).decision, 'deny')
  })

  it('leaves other MCP tools to the secret and agent guard only', () => {
    let called = false
    run('mcp_github_get_issue', () => ((called = true), cfDeny))
    assert.equal(called, false)
  })
})
