#!/usr/bin/env node
/**
 * PreToolUse hook (Claude Code: matcher `Bash`; Codex: its shell tools and `write_stdin`, see SHELL_TOOLS):
 * never type into the pane the human is using.
 *
 * `herdr agent prompt`, `herdr agent send-keys`, `herdr pane send-text`, `herdr pane send-keys` and
 * `herdr pane run` write keystrokes into a pane's input. If the human is halfway through typing a
 * prompt there, the agent's text merges with theirs and Enter submits both. The human can only be
 * typing in the UI-focused pane, so this denies those commands when their target pane is focused and
 * names the route that never touches an input box: the `SendMessage` tool (the message arrives in
 * the other session as a notice, and the human's draft is left alone).
 *
 * Allowed through (no output, normal permission flow):
 *  - outside Herdr (HERDR_ENV != 1), or a command with `--machine` (another machine's focus);
 *  - a target pane that is not focused (a fresh tab opened with --no-focus, a worker's tab);
 *  - a focused pane where nothing can be lost (#276): no agent in it, the shell itself in the foreground
 *    (no program running) and the last line of the pane a bare prompt (nothing typed after it). That is
 *    a tab the agent just opened that the human clicked over to look at. If any of that can't be read,
 *    the focused pane stays denied;
 *  - FLEET_ALLOW_PANE_INPUT=1 in the session's env (deliberate opt-out);
 *  - any error asking Herdr whether the target is focused (a workflow rule, not a security boundary).
 * Denied as well: a target given as a shell variable or substitution, since the guard can't check it.
 *
 * Only ever denies; never approves. Also delivers this session's queued fleet messages (#685, lib/fleet-inbox.mjs) as
 * additional context when it lets a command through.
 */
import { execFileSync } from 'node:child_process'

import { dropDataHeredocs } from './lib/heredoc.mjs'
import { drain } from './lib/fleet-inbox.mjs'
import { isMain } from './lib/is-main.mjs'

export const OVERRIDE = 'FLEET_ALLOW_PANE_INPUT'

/**
 * Tools that run a shell command. Claude Code and older Codex say `Bash` (`{ command }`); Codex 0.177 runs shell as
 * `exec_command` (`{ cmd, workdir }`) and also `shell`, `local_shell`, `unified_exec`, `container.exec` (#266).
 */
export const SHELL_TOOLS = new Set([
  'Bash',
  'exec_command',
  'shell',
  'local_shell',
  'unified_exec',
  'container.exec',
])
/** Codex: text typed into a process an earlier call left running; an open shell runs it as a command. */
export const STDIN_TOOLS = new Set(['write_stdin'])

const shellQuote = (s) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'"'"'`)}'`)

/**
 * A call's command text: `command` or `cmd`, a string or an argv (`["zsh", "-lc", "<script>"]` is the script);
 * for `write_stdin`, the text sent (`chars` or `input`). Null when there is none to read.
 */
export function commandOf(toolName, input = {}) {
  if (STDIN_TOOLS.has(toolName)) {
    const t = input?.chars ?? input?.input
    return typeof t === 'string' ? t : null
  }
  const c = input?.command ?? input?.cmd
  if (typeof c === 'string') return c
  if (Array.isArray(c) && c.length && c.every((x) => typeof x === 'string')) {
    if (c.length >= 3 && /(?:^|\/)(?:ba|z|da|k)?sh$/.test(c[0]) && /^-[a-z]*c[a-z]*$/.test(c[1]))
      return c[2]
    return c.map(shellQuote).join(' ')
  }
  return null
}

export const REASON =
  'That pane has focus, so the human may be typing in it: `herdr agent prompt` / `send-keys` / `pane send-text` / ' +
  '`pane run` would mix your text into their draft and submit it. Send it with the SendMessage tool instead ' +
  '(ListAgents for the name); it arrives as a notice and leaves their input alone. If the target is not in ' +
  'ListAgents (another Claude account, or not Claude), or the target is Codex, use `fleet-msg send <name> "<text>"`. ' +
  '`herdr agent prompt` is only for the first prompt into a pane you just opened with --no-focus (a focused ' +
  'pane passes only while it is a bare shell with an empty prompt line). ' +
  '(Override for a session: ' +
  OVERRIDE +
  '=1.)'

export const REASON_UNRESOLVED =
  'The target of this `herdr` input command is a shell variable or substitution, so the guard cannot check ' +
  'whether the human is typing in that pane. Use the literal agent name or pane id, or send it with SendMessage.'

const INPUT_CMD =
  /\bherdr\b((?:\s+--?[\w-]+(?:[ =](?!agent\b|pane\b)[^\s;&|]+)?)*)\s+(agent\s+(?:prompt|send-keys)|pane\s+(?:send-text|send-keys|run))\s+((?:"[^"]*"|'[^']*'|[^\s;&|])+)/g

/**
 * Every herdr input command in a shell string, with its raw target.
 * @param {string} command
 * @returns {{ verb: string, target: string, remote: boolean }[]}
 */
export function findInputCommands(command) {
  const out = []
  for (const m of dropDataHeredocs(String(command)).matchAll(INPUT_CMD)) {
    const target = m[3].replace(/^(["'])(.*)\1$/, '$2')
    out.push({ verb: m[2].replace(/\s+/g, ' '), target, remote: /--machine\b/.test(m[1]) })
  }
  return out
}

// Herdr answers in milliseconds; the margin is for a loaded machine (a timed-out focus lookup passes the call).
const HERDR_TIMEOUT_MS = 5000

/** Default focus lookup: `herdr pane get` for a pane id, `herdr agent get` for an agent name. */
export function herdrFocused(target) {
  const isPane = /^w[\w-]*:p[\w-]+$/.test(target)
  const args = isPane ? ['pane', 'get', target] : ['agent', 'get', target]
  const out = JSON.parse(
    execFileSync('herdr', args, {
      encoding: 'utf8',
      timeout: HERDR_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'ignore'],
    }),
  )
  const node = isPane ? out?.result?.pane : out?.result?.agent
  if (typeof node?.focused !== 'boolean') throw new Error('no focus field')
  return node.focused
}

const herdrJson = (args) =>
  JSON.parse(
    execFileSync('herdr', args, {
      encoding: 'utf8',
      timeout: HERDR_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'ignore'],
    }),
  )

/** A shell prompt with nothing typed after it: ends in a usual prompt character (`%`, `$`, `#`, `>`, `❯`…). */
export const BARE_PROMPT = /[%$#>❯➜λ»›]$/u

/**
 * True when the last non-blank line of a pane's text is a bare prompt. Blank text is not (nothing to tell).
 * @param {string} text
 */
export function promptLineEmpty(text) {
  const lines = String(text)
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+$/u, ''))
    .filter(Boolean)
  return lines.length > 0 && BARE_PROMPT.test(lines.at(-1))
}

/**
 * Default "nothing can be lost" check for a focused pane (#276): Herdr sees no agent in it, the shell
 * itself holds the terminal's foreground (no program running), and the pane's last line is a bare prompt.
 * Throws when any of that can't be read (the caller then denies).
 * @param {string} target pane id or agent name
 */
export function herdrIdleShell(target) {
  const isPane = /^w[\w-]*:p[\w-]+$/.test(target)
  const node = isPane
    ? herdrJson(['pane', 'get', target])?.result?.pane
    : herdrJson(['agent', 'get', target])?.result?.agent
  const paneId = node?.pane_id
  if (typeof paneId !== 'string' || !paneId) throw new Error('no pane id')
  if (node.agent) return false
  const proc = herdrJson(['pane', 'process-info', '--pane', paneId])?.result?.process_info
  const shell = proc?.shell_pid
  if (typeof shell !== 'number' || proc.foreground_process_group_id !== shell) return false
  const text = execFileSync(
    'herdr',
    ['pane', 'read', paneId, '--lines', '5', '--source', 'recent'],
    {
      encoding: 'utf8',
      timeout: HERDR_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'ignore'],
    },
  )
  return promptLineEmpty(text)
}

/**
 * @param {{ toolName?: string, toolInput?: Record<string, unknown>, env: NodeJS.ProcessEnv,
 *   isFocused?: (target: string) => boolean, isIdleShell?: (target: string) => boolean }} a
 * @returns {{ verdict: 'allow' | 'deny', reason?: string }}
 */
export function decide({
  toolName,
  toolInput = {},
  env,
  isFocused = herdrFocused,
  isIdleShell = herdrIdleShell,
}) {
  if (!SHELL_TOOLS.has(toolName) && !STDIN_TOOLS.has(toolName)) return { verdict: 'allow' }
  if (env.HERDR_ENV !== '1' || env[OVERRIDE] === '1') return { verdict: 'allow' }
  // A payload it can't read passes: a workflow rule, not a security boundary (unlike guard, which fails closed).
  const command = commandOf(toolName, toolInput) ?? ''
  for (const { target, remote } of findInputCommands(command)) {
    if (remote) continue
    if (/[$`]/.test(target)) return { verdict: 'deny', reason: REASON_UNRESOLVED }
    let focused
    try {
      focused = isFocused(target)
    } catch {
      continue
    }
    if (!focused) continue
    // Focused: allowed only when nothing can be lost (#276); unreadable state stays denied (fail closed).
    let idle = false
    try {
      idle = isIdleShell(target) === true
    } catch {
      idle = false
    }
    if (!idle) return { verdict: 'deny', reason: REASON }
  }
  return { verdict: 'allow' }
}

async function main() {
  let raw = ''
  for await (const chunk of process.stdin) raw += chunk
  const input = JSON.parse(raw || '{}')
  const { verdict, reason } = decide({
    toolName: input.tool_name,
    toolInput: input.tool_input,
    env: process.env,
  })
  if (verdict !== 'deny') {
    // #685: fleet messages queued for this working session arrive here, before its next shell command
    const mail = await drain(input.session_id)
    if (mail.length)
      process.stdout.write(
        JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: mail.join('\n') } }),
      )
    return
  }
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: reason,
      },
    }),
  )
}

if (isMain(import.meta.url)) {
  main().catch(() => process.exit(0))
}
