import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  OVERRIDE,
  REASON,
  REASON_UNRESOLVED,
  decide,
  findInputCommands,
} from '../scripts/herdr-input-guard.mjs'

const HERDR = { HERDR_ENV: '1' }
const focusedSet =
  (...ids) =>
  (t) =>
    ids.includes(t)
const bash = (command, env = HERDR, isFocused = focusedSet('coord', 'w1:p1')) =>
  decide({ toolName: 'Bash', toolInput: { command }, env, isFocused })

describe('findInputCommands', () => {
  it('finds every input verb and its target', () => {
    assert.deepEqual(
      findInputCommands(
        `herdr agent prompt coord "hi" ; herdr pane send-text w1:p2 'x' && herdr pane run w1:p3 "ls"`,
      ).map((c) => [c.verb, c.target]),
      [
        ['agent prompt', 'coord'],
        ['pane send-text', 'w1:p2'],
        ['pane run', 'w1:p3'],
      ],
    )
    assert.deepEqual(findInputCommands('herdr agent send-keys "w1:p1" esc')[0].target, 'w1:p1')
    assert.deepEqual(
      findInputCommands('herdr pane send-keys w1:p1 enter')[0].verb,
      'pane send-keys',
    )
  })

  it('reads through global flags and marks --machine as remote', () => {
    const [c] = findInputCommands('herdr --machine mini agent prompt coord "x"')
    assert.equal(c.target, 'coord')
    assert.equal(c.remote, true)
  })

  it('ignores read-only and layout commands', () => {
    assert.deepEqual(
      findInputCommands(
        'herdr agent get coord; herdr agent read coord; herdr pane read w1:p1; herdr agent start x --pane w1:p1',
      ),
      [],
    )
  })
})

describe('decide', () => {
  it('denies typing into the focused pane, by name or pane id', () => {
    assert.deepEqual(bash('herdr agent prompt coord "report: done"'), {
      verdict: 'deny',
      reason: REASON,
    })
    assert.equal(bash('herdr pane send-text w1:p1 "hello"').verdict, 'deny')
    assert.equal(bash('herdr pane run w1:p1 "pnpm test"').verdict, 'deny')
    assert.equal(bash('herdr agent send-keys coord enter').verdict, 'deny')
  })

  it('allows a pane that is not focused (a fresh --no-focus tab, a worker)', () => {
    assert.equal(bash('herdr agent prompt worker-a "Start: read the brief"').verdict, 'allow')
    assert.equal(bash('herdr pane run w1:p9 "pnpm test"').verdict, 'allow')
  })

  it('denies when any one command in the string hits the focused pane', () => {
    assert.equal(
      bash('herdr agent prompt worker-a "x"; herdr agent prompt coord "y"').verdict,
      'deny',
    )
  })

  it('denies a target it cannot resolve', () => {
    assert.deepEqual(bash('herdr agent prompt "$coord" "x"'), {
      verdict: 'deny',
      reason: REASON_UNRESOLVED,
    })
    assert.equal(bash('herdr pane run $(herdr pane current | jq -r .x) ls').verdict, 'deny')
  })

  it('ignores herdr commands quoted inside data heredocs (scripts, commit messages, files)', () => {
    const py = "python3 - <<'EOF'\nold = 'herdr pane run \"$p\" claude'\nEOF\ngit diff --stat"
    assert.equal(bash(py).verdict, 'allow')
    const msg = 'git commit -F - <<EOF\ndocs: use herdr agent prompt coord only once\nEOF'
    assert.equal(bash(msg).verdict, 'allow')
    // a heredoc that feeds a shell still runs its lines: checked
    assert.equal(bash('bash <<EOF\nherdr agent prompt coord hi\nEOF').verdict, 'deny')
    assert.equal(bash('cat <<EOF | sh\nherdr pane run "$p" ls\nEOF').verdict, 'deny')
    // unterminated: everything is checked
    assert.equal(bash("python3 - <<'EOF'\nherdr agent prompt coord hi").verdict, 'deny')
  })

  it('lets through: outside Herdr, the override, other machines, other tools, lookup errors', () => {
    assert.equal(bash('herdr agent prompt coord "x"', {}).verdict, 'allow')
    assert.equal(
      bash('herdr agent prompt coord "x"', { ...HERDR, [OVERRIDE]: '1' }).verdict,
      'allow',
    )
    assert.equal(bash('herdr --machine mini agent prompt coord "x"').verdict, 'allow')
    assert.equal(decide({ toolName: 'Read', toolInput: {}, env: HERDR }).verdict, 'allow')
    const broken = () => {
      throw new Error('no herdr')
    }
    assert.equal(bash('herdr agent prompt coord "x"', HERDR, broken).verdict, 'allow')
  })
})

describe('Codex shell payloads (#266)', () => {
  const codex = (toolName, toolInput) =>
    decide({ toolName, toolInput, env: HERDR, isFocused: focusedSet('coord') })
  it('exec_command with cmd as a string or a zsh -lc argv', () => {
    assert.equal(
      codex('exec_command', { cmd: 'herdr agent prompt coord "hi"', workdir: '/x' }).verdict,
      'deny',
    )
    assert.equal(
      codex('exec_command', { cmd: ['zsh', '-lc', 'herdr pane send-text coord "x"'] }).verdict,
      'deny',
    )
    assert.equal(
      codex('exec_command', { cmd: ['herdr', 'agent', 'prompt', 'coord', 'hi there'] }).verdict,
      'deny',
    )
    assert.equal(codex('exec_command', { cmd: 'herdr agent prompt other "hi"' }).verdict, 'allow')
  })
  it('shell, local_shell and unified_exec read command the same way', () => {
    for (const tool of ['shell', 'local_shell', 'unified_exec', 'container.exec'])
      assert.equal(
        codex(tool, { command: ['bash', '-c', 'herdr agent prompt coord x'] }).verdict,
        'deny',
        tool,
      )
  })
  it('write_stdin: text typed into a running shell is checked', () => {
    assert.equal(
      codex('write_stdin', { session_id: 1, chars: 'herdr agent prompt coord "x"\n' }).verdict,
      'deny',
    )
    assert.equal(codex('write_stdin', { session_id: 1, chars: 'ls\n' }).verdict, 'allow')
  })
  it('an unreadable payload or another tool passes (a workflow rule, not a security boundary)', () => {
    assert.equal(codex('exec_command', { cmd: { weird: true } }).verdict, 'allow')
    assert.equal(codex('apply_patch', { command: 'herdr agent prompt coord x' }).verdict, 'allow')
  })
})
