import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  OVERRIDE,
  REASON,
  REASON_UNRESOLVED,
  decide,
  findInputCommands,
  promptLineEmpty,
} from '../scripts/herdr-input-guard.mjs'

const HERDR = { HERDR_ENV: '1' }
const focusedSet =
  (...ids) =>
  (t) =>
    ids.includes(t)
const busy = () => false
const bash = (command, env = HERDR, isFocused = focusedSet('coord', 'w1:p1'), isIdleShell = busy) =>
  decide({ toolName: 'Bash', toolInput: { command }, env, isFocused, isIdleShell })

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
    decide({ toolName, toolInput, env: HERDR, isFocused: focusedSet('coord'), isIdleShell: busy })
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

describe('focused pane where nothing can be lost (#276)', () => {
  it('decide: a focused idle shell passes; busy or unreadable stays denied', () => {
    const idle = (t) => t === 'w1:p1'
    assert.equal(bash('herdr pane run w1:p1 "echo hi"', HERDR, undefined, idle).verdict, 'allow')
    assert.equal(bash('herdr agent prompt coord "x"', HERDR, undefined, idle).verdict, 'deny')
    const unreadable = () => {
      throw new Error('no herdr')
    }
    assert.equal(bash('herdr pane run w1:p1 ls', HERDR, undefined, unreadable).verdict, 'deny')
    assert.equal(bash('herdr pane run w1:p1 ls', HERDR, undefined, () => 'yes').verdict, 'deny')
  })

  it('promptLineEmpty: a bare prompt as the last non-blank line', () => {
    assert.equal(promptLineEmpty('Last login: Mon\nuser@host repo %\n\n'), true)
    assert.equal(promptLineEmpty('user@host repo % \n'), true)
    assert.equal(promptLineEmpty('bash-5.2$ '), true)
    assert.equal(promptLineEmpty('~/repo ❯'), true)
    assert.equal(promptLineEmpty('user@host repo % ls -la'), false)
    assert.equal(promptLineEmpty('user@host repo % echo hi'), false)
    assert.equal(promptLineEmpty('Compiling…'), false)
    assert.equal(promptLineEmpty(''), false)
    assert.equal(promptLineEmpty('\n  \n'), false)
  })

  // End to end through the hook script, with a fake `herdr` on PATH serving fixture files.
  const script = join(dirname(fileURLToPath(import.meta.url)), '../scripts/herdr-input-guard.mjs')
  const SHELL_PID = 4242
  const fakeHerdr = ({ pane, agent, proc, read }) => {
    const dir = mkdtempSync(join(tmpdir(), 'input-guard-'))
    const put = (name, v) =>
      v !== undefined &&
      writeFileSync(join(dir, name), typeof v === 'string' ? v : JSON.stringify(v))
    put('pane.json', pane && { result: { pane } })
    put('agent.json', agent && { result: { agent } })
    put('proc.json', proc && { result: { process_info: proc } })
    put('read.txt', read)
    writeFileSync(
      join(dir, 'herdr'),
      `#!/bin/sh
d="${dir}"
case "$1 $2" in
  "pane get") f=pane.json ;;
  "agent get") f=agent.json ;;
  "pane process-info") f=proc.json ;;
  "pane read") f=read.txt ;;
  *) exit 2 ;;
esac
[ -f "$d/$f" ] || exit 1
cat "$d/$f"
`,
    )
    chmodSync(join(dir, 'herdr'), 0o755)
    return dir
  }
  const run = (dir, command) => {
    const r = spawnSync(process.execPath, [script], {
      input: JSON.stringify({ tool_name: 'Bash', tool_input: { command } }),
      encoding: 'utf8',
      env: { PATH: `${dir}:${process.env.PATH}`, HERDR_ENV: '1' },
    })
    return r.stdout.includes('"deny"') ? 'deny' : 'allow'
  }
  const freshPane = { pane_id: 'w1:p7', focused: true, agent_status: 'unknown' }
  const shellFg = { shell_pid: SHELL_PID, foreground_process_group_id: SHELL_PID }
  const RUN = 'herdr pane run w1:p7 "echo hi"'

  it('allows the first pane run into a focused, just-opened tab', () => {
    const dir = fakeHerdr({ pane: freshPane, proc: shellFg, read: 'user@host repo %\n' })
    assert.equal(run(dir, RUN), 'allow')
  })

  it('allows a named pane with no agent yet (agent prompt by name)', () => {
    const dir = fakeHerdr({ agent: { ...freshPane, name: 'x' }, proc: shellFg, read: '$ \n' })
    assert.equal(run(dir, 'herdr agent prompt x "Start"'), 'allow')
  })

  it('denies a focused shell with typed text', () => {
    const dir = fakeHerdr({
      pane: freshPane,
      proc: shellFg,
      read: 'user@host repo % git commit -m "half\n',
    })
    assert.equal(run(dir, RUN), 'deny')
  })

  it('denies a focused pane running an agent', () => {
    const dir = fakeHerdr({
      pane: { ...freshPane, agent: 'some-agent', agent_status: 'idle' },
      proc: shellFg,
      read: '>\n',
    })
    assert.equal(run(dir, RUN), 'deny')
    const named = fakeHerdr({
      agent: { ...freshPane, agent: 'some-agent', name: 'coord' },
      proc: shellFg,
      read: '>\n',
    })
    assert.equal(run(named, 'herdr agent prompt coord "x"'), 'deny')
  })

  it('denies a focused shell with a program in the foreground', () => {
    const dir = fakeHerdr({
      pane: freshPane,
      proc: { shell_pid: SHELL_PID, foreground_process_group_id: 5000 },
      read: 'password: %\n',
    })
    assert.equal(run(dir, RUN), 'deny')
  })

  it('fails closed when the focused pane state cannot be read', () => {
    assert.equal(run(fakeHerdr({ pane: freshPane, read: '%\n' }), RUN), 'deny') // no process-info
    assert.equal(run(fakeHerdr({ pane: freshPane, proc: shellFg }), RUN), 'deny') // no pane read
    assert.equal(run(fakeHerdr({ pane: freshPane, proc: {}, read: '%\n' }), RUN), 'deny')
    assert.equal(
      run(fakeHerdr({ pane: freshPane, proc: shellFg, read: 'no prompt here' }), RUN),
      'deny',
    )
  })

  it('still allows an unfocused pane, and a pane Herdr cannot find', () => {
    const dir = fakeHerdr({ pane: { ...freshPane, focused: false, agent: 'some-agent' } })
    assert.equal(run(dir, RUN), 'allow')
    assert.equal(run(fakeHerdr({}), RUN), 'allow')
  })
})
