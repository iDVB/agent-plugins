import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

import { parsePatch } from '../secret-guard/lib/rules.mjs'

// The guard's Codex paths (#176): the same scripts run with `--harness codex` from hooks/codex.json.
const GUARD = join(dirname(fileURLToPath(import.meta.url)), '..')
const PRE = join(GUARD, 'secret-guard', 'pretooluse.mjs')
const POST = join(GUARD, 'secret-guard', 'posttooluse.mjs')
const TOKEN = `ghp_${'A1b2C3d4'.repeat(5)}` // a fake GitHub token shape

/**
 * This process's env without the caller's loadout markers. A runner started on a loadout carries FLEET_MCP, which
 * would deny every `mcp__` tool outside its list; hook runs judge as a hand-started session (#258).
 */
const CLEAN_ENV = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^FLEET_(?:LOADOUT|LOADOUT_HOOKS|SPAWN|ZONES|MCP)$/.test(k)))

/** The hook's JSON answer, or {} when it exits silently (no objection). */
function run(script, event, harness) {
  const args = harness ? [script, '--harness', harness] : [script]
  const out = execFileSync(process.execPath, args, {
    input: JSON.stringify(event),
    encoding: 'utf8',
    env: CLEAN_ENV,
  })
  return out.trim() === '' ? {} : JSON.parse(out)
}
const pre = (tool_name, tool_input, harness) =>
  run(PRE, { hook_event_name: 'PreToolUse', tool_name, tool_input, cwd: GUARD }, harness)
    .hookSpecificOutput ?? {}

describe('PreToolUse on Codex', () => {
  it('denies a value-printing shell command, as on Claude', () => {
    assert.equal(
      pre('Bash', { command: 'doppler secrets --project global --config dev' }, 'codex')
        .permissionDecision,
      'deny',
    )
  })

  // #264: Codex rejects updatedInput on a shell call (the hook then "fails" and the command runs unfiltered), so a
  // command that can print a secret is denied with its output-filtered form; sent back verbatim, that form passes.
  const wrappedOf = (d) => d.permissionDecisionReason.split('\n\n')[1]
  for (const [tool, input] of [
    ['Bash', { command: 'doppler secrets --only-names --project global --config dev' }],
    ['exec_command', { cmd: 'cat .env', workdir: '/tmp' }],
    ['exec_command', { cmd: ['/bin/zsh', '-lc', 'cat .env'] }],
    ['shell', { command: ['bash', '-c', 'cat .env'] }],
  ]) {
    it(`denies ${tool} ${JSON.stringify(input).slice(0, 50)} with the filtered command to run instead, never updatedInput`, () => {
      const d = pre(tool, input, 'codex')
      assert.equal(d.permissionDecision, 'deny')
      assert.equal(d.updatedInput, undefined, 'Codex cannot rewrite a shell call')
      assert.match(wrappedOf(d), /__SECRET_GUARD__$/)
      assert.deepEqual(pre(tool, { cmd: wrappedOf(d) }, 'codex'), {}, 'the filtered form, sent back, runs')
    })
  }

  it('Claude still gets the rewrite, and ignores Codex-only tool names', () => {
    const d = pre('Bash', { command: 'cat .env' })
    assert.equal(d.permissionDecision, undefined, 'never auto-approve')
    assert.match(d.updatedInput?.command ?? '', /__SECRET_GUARD__/)
    assert.deepEqual(pre('exec_command', { cmd: 'cat .env' }), {})
  })

  it('denies a Codex shell call whose command it cannot read (fail closed)', () => {
    for (const input of [{}, { argv: ['cat', '.env'] }, { cmd: 7 }, { cmd: [1, 2] }]) {
      const d = pre('exec_command', input, 'codex')
      assert.equal(d.permissionDecision, 'deny', JSON.stringify(input))
      assert.match(d.permissionDecisionReason, /fail-closed/)
    }
  })

  it('checks exec_command like Bash: a value-printing command and an agent-guard ask are denied, a plain one passes', () => {
    assert.equal(pre('exec_command', { cmd: 'doppler secrets --project global --config dev' }, 'codex').permissionDecision, 'deny')
    assert.match(pre('exec_command', { cmd: 'gh workflow run canary.yml' }, 'codex').permissionDecisionReason, /Codex has no yes\/no hook prompt/)
    assert.deepEqual(pre('exec_command', { cmd: 'git status', workdir: '/tmp' }, 'codex'), {})
  })

  it('denies text typed into a running process that can print a secret; plain keystrokes pass', () => {
    assert.equal(pre('write_stdin', { session_id: 1, chars: 'cat .env\n' }, 'codex').permissionDecision, 'deny')
    assert.deepEqual(pre('write_stdin', { session_id: 1, chars: '' }, 'codex'), {})
    assert.deepEqual(pre('write_stdin', { session_id: 1, chars: 'git status\n' }, 'codex'), {})
    assert.equal(pre('write_stdin', { session_id: 1 }, 'codex').permissionDecision, 'deny', 'unreadable: fail closed')
  })

  it('turns an ask into a deny that sends the agent to the person (Codex has no ask)', () => {
    const claude = pre('Bash', { command: 'gh workflow run canary.yml' })
    assert.equal(claude.permissionDecision, 'ask', 'Claude still asks')
    const codex = pre('Bash', { command: 'gh workflow run canary.yml' }, 'codex')
    assert.equal(codex.permissionDecision, 'deny')
    assert.match(codex.permissionDecisionReason, /agent-guard/)
    assert.match(codex.permissionDecisionReason, /Codex has no yes\/no hook prompt/)
  })

  it('turns an MCP merge ask into a deny', () => {
    const input = { owner: 'o', repo: 'r', pullNumber: 'x' }
    assert.equal(pre('mcp__github__merge_pull_request', input).permissionDecision, 'ask')
    assert.equal(pre('mcp__github__merge_pull_request', input, 'codex').permissionDecision, 'deny')
  })

  it('passes a plain command with no output', () => {
    assert.deepEqual(pre('Bash', { command: 'git status' }, 'codex'), {})
  })
})

describe('apply_patch on Codex', () => {
  const patch = (body) => `*** Begin Patch\n${body}\n*** End Patch`

  it('denies a patch to Claude settings or the guard config', () => {
    for (const p of ['.claude/settings.json', 'fleet.config.json']) {
      const d = pre('apply_patch', { command: patch(`*** Update File: ${p}\n@@\n-a\n+b`) }, 'codex')
      assert.equal(d.permissionDecision, 'deny', p)
      assert.match(d.permissionDecisionReason, /settings-write/)
    }
  })

  it('denies a write to the board reply key with its own reason, not the settings one (#195)', () => {
    const file = `${process.env.HOME}/.config/fleet/board-reply.pub`
    for (const [tool, input, harness] of [
      ['Write', { file_path: file, content: 'x' }, undefined],
      ['Edit', { file_path: file, old_string: 'a', new_string: 'b' }, undefined],
      ['apply_patch', { command: patch(`*** Update File: ${file}\n@@\n-a\n+b`) }, 'codex'],
    ]) {
      const d = pre(tool, input, harness)
      assert.equal(d.permissionDecision, 'deny', tool)
      assert.match(d.permissionDecisionReason, /board-reply-key/, tool)
      assert.doesNotMatch(d.permissionDecisionReason, /settings file/, tool)
    }
  })

  it('denies a patch that moves a file onto a git config', () => {
    const d = pre(
      'apply_patch',
      { command: patch('*** Update File: notes.txt\n*** Move to: .git/config\n@@\n+x') },
      'codex',
    )
    assert.equal(d.permissionDecision, 'deny')
  })

  it('denies a patch that writes a credential value', () => {
    const d = pre(
      'apply_patch',
      { command: patch(`*** Add File: notes.txt\n+token = ${TOKEN}`) },
      'codex',
    )
    assert.equal(d.permissionDecision, 'deny')
    assert.match(d.permissionDecisionReason, /GITHUB_TOKEN/)
  })

  it('reads a patch that arrives under an Edit/Write name', () => {
    assert.equal(
      pre(
        'Edit',
        { command: patch('*** Update File: .claude/settings.local.json\n@@\n+x') },
        'codex',
      ).permissionDecision,
      'deny',
    )
  })

  it('passes an ordinary patch', () => {
    assert.deepEqual(
      pre('apply_patch', { command: patch('*** Add File: notes.txt\n+hello') }, 'codex'),
      {},
    )
  })

  it('parsePatch lists every file with its added and removed lines', () => {
    const files = parsePatch(
      patch(
        '*** Add File: a.txt\n+one\n+two\n*** Update File: b.txt\n*** Move to: c.txt\n@@\n-old\n+new\n*** Delete File: d.txt',
      ),
    )
    assert.deepEqual(files, [
      { path: 'a.txt', added: 'one\ntwo', removed: '' },
      { path: 'b.txt', added: 'new', removed: 'old' },
      { path: 'c.txt', added: 'new', removed: 'old' },
      { path: 'd.txt', added: '', removed: '' },
    ])
  })
})

describe('PostToolUse on Codex', () => {
  const event = (tool_response) => ({
    hook_event_name: 'PostToolUse',
    tool_name: 'Bash',
    tool_input: { command: 'cat x' },
    tool_response,
  })

  it('blocks a result with a credential and hands back the redacted text', () => {
    const out = run(POST, event({ stdout: `line one\nkey=${TOKEN}\n`, stderr: '' }), 'codex')
    assert.equal(out.decision, 'block')
    assert.ok(!out.reason.includes(TOKEN), 'the value is not in the reason')
    assert.match(out.reason, /line one/)
    assert.match(out.reason, /GITHUB_TOKEN/)
  })

  it('says nothing about a clean result', () => {
    assert.deepEqual(run(POST, event({ stdout: 'all good\n' }), 'codex'), {})
  })

  it('Claude still gets updatedOutput', () => {
    const out = run(POST, event(`key=${TOKEN}`))
    assert.equal(out.decision, undefined)
    assert.ok(!out.hookSpecificOutput.updatedOutput.includes(TOKEN))
  })
})

describe('hooks/codex.json', () => {
  const hooks = JSON.parse(readFileSync(join(GUARD, 'hooks', 'codex.json'), 'utf8')).hooks

  it('every command names --harness codex for the scripts that differ, and every script exists', () => {
    for (const groups of Object.values(hooks)) {
      for (const g of groups) {
        for (const h of g.hooks) {
          const script = h.command.match(/\$PLUGIN_ROOT\/([\w/.-]+)/)?.[1]
          assert.ok(script && existsSync(join(GUARD, script)), `${h.command}: script missing`)
          if (/pretooluse|posttooluse|selftest/.test(script))
            assert.match(h.command, /--harness codex/, script)
          assert.doesNotMatch(h.command, /CLAUDE_PLUGIN_ROOT/, 'Codex sets PLUGIN_ROOT')
        }
      }
    }
  })

  it('the shell hooks match the names Codex gives a shell call (#264)', () => {
    const matchers = (event) => hooks[event].map((g) => new RegExp(`^(?:${g.matcher})$`))
    for (const tool of ['Bash', 'exec_command', 'write_stdin', 'apply_patch'])
      assert.ok(matchers('PreToolUse').some((m) => m.test(tool)), `PreToolUse ${tool}`)
    for (const tool of ['Bash', 'exec_command'])
      assert.ok(matchers('PostToolUse').some((m) => m.test(tool)), `PostToolUse ${tool}`)
  })

  it('the Codex self-test passes (silent)', () => {
    const out = execFileSync(
      'sh',
      [join(GUARD, 'secret-guard', 'selftest.sh'), '--harness', 'codex'],
      { encoding: 'utf8', env: CLEAN_ENV },
    )
    assert.equal(out, '')
  })
})
