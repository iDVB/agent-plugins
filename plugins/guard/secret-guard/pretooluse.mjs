#!/usr/bin/env node
/**
 * PreToolUse hook — the load-bearing layer of secret-exposure prevention.
 *
 * Three jobs, in order:
 *
 *  1. DENY a command whose text already contains a credential-shaped token. By the time
 *     the model is typing a value into a command, the value is in its context and the
 *     command text alone lands in the transcript verbatim — the output wrapper cannot
 *     help with that. (Verified: Claude Code records the ORIGINAL tool_input.command in
 *     the transcript, not the rewritten one.)
 *  2. DENY the handful of command shapes whose whole purpose is to surface a value, and
 *     name the sanctioned alternative in the denial reason so the agent re-routes rather
 *     than reaching for a creative equivalent.
 *  3. Otherwise no objection. A command that can print a secret (lib/filter.mjs: anything
 *     not on its short pass-through list — doppler/secret, env dumps, credential paths,
 *     scripts and interpreters, unknown programs) is rewritten via `updatedInput` so both
 *     stdout and stderr pass through the redactor, whether the value came from doppler,
 *     curl -v, a python script, a heredoc or a stack trace. Plain commands (git, gh, ls,
 *     tests) run as typed: a rewrite makes auto mode ask for the call again (#172), and the
 *     PostToolUse hook still redacts their output before the model sees it.
 *
 * Fails CLOSED on its own errors: if this hook cannot decide, it denies.
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { spawnSync } from 'node:child_process'

import { BOARD_REPLY_PUB, BOARD_REPLY_WHY, HUMAN_ONLY_SET, addedSwitchAssignment, askConfigOn, askableConfigFile, checkCommand, configWriteAsk, checkMcpAccess, credentialScope, zoneOf, dietHint, isClaudeSettingsPath, isEnvFile, isGitConfigPath, loadPlatformContext } from './lib/agent-guard.mjs'
import { askPrompt, loadGates } from './lib/ask-prompt.mjs'
import { CONFIG } from './lib/config.mjs'
import { checkMcp } from './lib/mcp.mjs'
import { ALLOW_LINE, findStructural, findStructuralBlocking } from './lib/patterns.mjs'
import { wrapReason } from './lib/filter.mjs'
import { REVEAL_SHAPES, UNWRAPPABLE, WRITE_FIELDS, WRITE_TOOLS, commandSegments, parsePatch } from './lib/rules.mjs'
import { buildWrapper, unwrap } from './lib/wrap.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const RUNNER = join(HERE, 'run-filtered.mjs')
const READ_TOOLS = new Set(['Read', 'Grep', 'Glob', 'NotebookRead'])

/** Which harness runs this hook: `--harness codex` in hooks/codex.json, else Claude Code. */
const HARNESS_AT = process.argv.indexOf('--harness')
const HARNESS = HARNESS_AT > 1 && process.argv[HARNESS_AT + 1] === 'codex' ? 'codex' : 'claude'
const CODEX_ASK =
  'Codex has no yes/no hook prompt, so the guard blocks this instead of asking. Show the person the lines above in chat ' +
  'and ask them to run it themselves. Do not retry it or run it another way.'

/**
 * What Codex's hooks name a shell call. 0.177 runs shell commands as `exec_command` (`{ cmd, workdir }`), often nested
 * in its JavaScript `exec` tool; older builds and the docs say `Bash` (`{ command }`). All are checked alike (#264).
 */
const CODEX_SHELL_TOOLS = new Set(['Bash', 'exec_command', 'shell', 'local_shell', 'unified_exec', 'container.exec'])
/** Codex: text typed into a process an earlier call left running (an open shell reads it as a command). */
const CODEX_STDIN_TOOLS = new Set(['write_stdin'])

const shellQuote = (s) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'"'"'`)}'`)

/** A shell call's command text: a string, or an argv (`["zsh", "-lc", "<script>"]` is the script). Null: unreadable. */
function shellCommandOf(input) {
  const c = input?.command ?? input?.cmd
  if (typeof c === 'string') return c
  if (Array.isArray(c) && c.length && c.every((x) => typeof x === 'string')) {
    if (c.length >= 3 && /(?:^|\/)(?:ba|z|da|k)?sh$/.test(c[0]) && /^-[a-z]*c[a-z]*$/.test(c[1])) return c[2]
    return c.map(shellQuote).join(' ')
  }
  return null
}

const eventCwd = (event) => (typeof event.cwd === 'string' ? event.cwd : process.cwd())

/**
 * The checks on a file write (Write/Edit, a Codex apply_patch): protected paths, the repo-mode switch,
 * credential stores, a live credential in the text. Denies, or returns when there is no objection.
 * @param {string} toolName @param {string | undefined} target
 * @param {unknown[]} written all text written (repo-mode check) @param {unknown[]} structural text checked for credentials
 */
/** A file tool on a path in a zone this session doesn't hold (#258). Parents count only for a search (`ancestor`). */
function checkZone(toolName, paths, cwd, { ancestor = false } = {}) {
  for (const p of paths) {
    const hit = zoneOf(p, cwd)
    if (hit && (ancestor || !hit.ancestor)) {
      deny(
        `agent-guard: blocked (zone) — ${toolName} on ${p}: ${hit.ancestor ? 'a search over a parent of' : 'a path in'} zone "${hit.zone}", ` +
          "which this session doesn't hold (FLEET_ZONES). Ask your coordinator (or the human) for an agent that holds it; don't retry another way.",
      )
    }
  }
}

/**
 * An Edit/Write/MultiEdit of the repo config or tree loadout that the human may approve (#324): the ask item, a deny
 * reason when the guard can't tell what the file would hold, or null (ask off, or not one of those files).
 */
function fileToolConfigAsk(toolName, target, toolInput, cwd) {
  const file = askableConfigFile(target, cwd, gitRead)
  if (!file || !askConfigOn(file.top)) return null
  let before = null
  try {
    before = readFileSync(file.real, 'utf8')
  } catch {}
  const hint = 'the guard could not work out what the file would hold; read it and write the whole file with Write'
  let after = null
  if (typeof toolInput.content === 'string') after = toolInput.content
  else if (before !== null) {
    const edits = Array.isArray(toolInput.edits) ? toolInput.edits : [toolInput]
    after = before
    for (const e of edits) {
      if (typeof e?.old_string !== 'string' || typeof e?.new_string !== 'string' || !e.old_string) return { deny: hint }
      const n = after.split(e.old_string).length - 1
      if (n === 0 || (n > 1 && !e.replace_all)) return { deny: hint }
      after = e.replace_all ? after.split(e.old_string).join(e.new_string) : after.replace(e.old_string, () => e.new_string)
    }
  }
  if (after === null) return { deny: hint }
  return configWriteAsk(file, before, after, toolName)
}

/**
 * The text a file tool replaces and the text it leaves (#321), for the guard-switch content check: the whole file
 * before and after when the edit can be applied to it, else the fragments (old_string vs new_string; for a tool that
 * sends no old text, nothing vs the new text, which is the strict side).
 * @returns {{ before: string, after: string }}
 */
function contentChange(target, toolInput, cwd) {
  let disk = ''
  try {
    if (target) disk = readFileSync(resolve(cwd, String(target).replace(/^~(?=\/|$)/, homedir())), 'utf8')
  } catch {}
  const str = (v) => (typeof v === 'string' ? v : Array.isArray(v) ? v.join('') : '')
  if (typeof toolInput.content === 'string') return { before: disk, after: toolInput.content }
  const edits = Array.isArray(toolInput.edits) ? toolInput.edits : [toolInput]
  const oldOf = (e) => str(e?.old_string ?? e?.oldString)
  const newOf = (e) => str(e?.new_string ?? e?.newString ?? e?.new_source)
  let after = disk
  for (const e of edits) {
    const from = oldOf(e)
    const n = from ? after.split(from).length - 1 : 0
    if (!disk || n === 0 || (n > 1 && !(e.replace_all ?? e.replaceAll))) {
      return { before: edits.map(oldOf).join('\n'), after: edits.map(newOf).join('\n') }
    }
    after = e.replace_all ?? e.replaceAll ? after.split(from).join(newOf(e)) : after.replace(from, () => newOf(e))
  }
  return { before: disk, after }
}

/** A file write that adds a guard-switch assignment (#321). */
function checkSwitchContent(toolName, target, change) {
  const name = change && addedSwitchAssignment(change.before, change.after)
  if (!name) return
  deny(
    `agent-guard: blocked (guard-switch) — this ${toolName} adds an assignment of ${name} to ${target ?? 'a file'}: a guard ` +
      'switch turns a guard off, so only the human sets it, when starting their own session. Keeping, moving or removing an ' +
      'existing one passes, and so does naming it without `=` or `:` after it (in a test, build the name from parts).',
  )
}

function checkFileWrite(toolName, target, written, structural, cwd, toolInput = null, change = null) {
  if (target) checkZone(toolName, [target], cwd)
  if (target && isGitConfigPath(target, cwd)) {
    deny(
      `agent-guard: blocked (git-config-write) — ${target} is a git config file; a remote.<r>.push or branch merge ` +
        'mapping there sends pushes to main. Use `git config <key> <value>` for ordinary keys; push/remote/url keys are the human\'s.',
    )
  }
  if (target && isClaudeSettingsPath(target, cwd) && BOARD_REPLY_PUB.test(String(target))) {
    deny(`agent-guard: blocked (board-reply-key) — writing ${target}: ${BOARD_REPLY_WHY}. Ask the human; don't retry another way.`)
  }
  // the repo config or tree loadout with the ask on (#324): asked at the end, after every other check here
  const configAsk = target && toolInput && isClaudeSettingsPath(target, cwd) ? fileToolConfigAsk(toolName, target, toolInput, cwd) : null
  if (configAsk && 'deny' in configAsk) deny(`agent-guard: blocked (settings-write) — ${configAsk.deny}.`)
  if (target && isClaudeSettingsPath(target, cwd) && !configAsk) {
    deny(
      `agent-guard: blocked (settings-write) — ${target} is a settings or loadout file: it registers these guard hooks, ` +
        `is the guard's own config or chooses what a session loads. The human edits these files; tell them what to change${dietHint(target)}.`,
    )
  }
  if (target && isEnvFile(target) && written.some((v) => typeof v === 'string' && HUMAN_ONLY_SET.test(v))) {
    deny(
      `agent-guard: blocked (repo-mode) — this ${toolName} sets a human-only switch in ${target} (the repo mode, a guard ` +
        'switch or a loadout selector): it loosens the guard or picks what sessions load, so only the human sets it.',
    )
  }
  checkSwitchContent(toolName, target, change ?? (toolInput ? contentChange(target, toolInput, cwd) : null))
  if (target && credentialScope(target, cwd) === 'inside') {
    deny(`agent-guard: blocked (credential-store) — ${target} is a credential store (the human's logins); agents never write there.`)
  }
  for (const value of structural) {
    if (typeof value !== 'string') continue
    const hits = findStructuralBlocking(value)
    if (hits.length > 0) {
      deny(
        `secret-guard: this ${toolName} would write ${hits.map((h) => h.cls).join(', ')} into ` +
          `${target ?? 'a file'}. Committing or even staging a live credential means it must be ` +
          `rotated. Reference the secret by NAME and let it resolve at runtime.\n` +
          `If this really is a documentation or test EXAMPLE, append \`${ALLOW_LINE}\` to that line — it is ` +
          `greppable and shows up in review. Do not use it to move a real value.` +
          SANCTIONED,
      )
    }
  }
  if (configAsk) askFirst(toolInput, null, askPrompt([configAsk.item], { run: ghRead, cwd, gates: null }))
}

/**
 * Read-only git query for the agent guard (which branch, where it pushes), run with the command's own
 * git-relevant variables (`env`) on top of this process's, so it reads the config that git would.
 */
function gitRead(args, cwd, env) {
  const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', timeout: 3000, env: env ? { ...process.env, ...env } : process.env })
  return r.status === 0 ? r.stdout.trim() || null : null
}

const SECRET = CONFIG.secretCommands[0] ?? '<your secret helper>'

/** @param {{ id: string, why: string }} hit */
function agentGuardReason(hit) {
  return [
    `agent-guard: blocked (${hit.id}) — ${hit.why}.`,
    '',
    'Agents never change repo settings/rulesets/environments/Actions secrets, touch the human\'s GitHub',
    'login, credential stores or the clipboard, or use prod (Doppler prd, the prod Cloudflare account,',
    'prod Pulumi stacks, STAGE=prod, the dev-platform config/stage). Stop and ask the human; they run it',
    'themselves (`! <cmd>` in Claude Code). Do not retry with a different spelling.',
    'Fine without asking: gh pr create/view/checks/comment, gh api GETs, git push (main\'s ruleset refuses',
    `a direct push), ${SECRET} and doppler on dev configs. Merges, approvals and workflow dispatch/re-run/cancel`,
    'are yours to run: the human gets one yes/no prompt.',
  ].join('\n')
}

/** Read-only gh for the ask prompt (PR title/base/files, run details). Throws on failure. */
function ghRead(args, cwd) {
  const r = spawnSync('gh', args, { cwd, encoding: 'utf8', timeout: 6000, stdio: ['ignore', 'pipe', 'pipe'] })
  if (r.error) throw r.error
  if (r.status !== 0) throw new Error((r.stderr || `gh exited ${r.status}`).trim().split('\n')[0])
  return r.stdout
}

function respond(obj) {
  process.stdout.write(JSON.stringify(obj))
  process.exit(0)
}

/**
 * No objection: exit with no output, so the call goes through the user's normal permission flow
 * (prompts, allow rules, plan/auto mode). The guard denies or asks; it never approves. Answering
 * `allow` here would skip the user's approval prompt for every Bash/Write/Edit call it doesn't
 * block (a security review finding, CWE-863).
 */
function pass() {
  process.exit(0)
}

function deny(reason) {
  respond({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reason,
    },
  })
}

/**
 * Wrap the command's output in the redaction filter WITHOUT a permission decision: the rewritten call
 * still goes through the normal permission flow. (A command hook from settings or a plugin's hooks
 * file may change a Bash call this way without auto mode rejecting it; see the Claude Code hooks
 * docs, "PreToolUse updatedInput in auto mode".) Permission rules are matched against the wrapped
 * command, so a narrow `Bash(<cmd>)` allow rule may now prompt; that is the safe direction.
 */
function rewrite(toolInput, command, why) {
  // Codex can't rewrite a shell call (0.177: "updatedInput without permissionDecision:allow", and no rewrite of an
  // exec_command payload); the hook then counts as failed and the command runs unfiltered. So deny and hand the agent
  // the filtered form to run instead; sent back verbatim, the guard unwraps and checks it, then lets it run (#264).
  if (HARNESS === 'codex') {
    deny(
      `secret-guard: this command can print a secret${typeof why === 'string' && why ? ` (${why})` : ''}, so its output must ` +
        'pass through the redaction filter, and Codex hooks cannot rewrite a shell call. Run exactly this instead (the same ' +
        `command, output filtered):\n\n${command}\n\nDo not run the original another way.`,
    )
  }
  respond({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      updatedInput: { ...toolInput, command },
    },
  })
}

/**
 * Ask the human first (agent guard: merge, approve, workflow dispatch/re-run/cancel). Claude Code
 * shows a yes/no prompt with `reason`, also in auto mode; a command that can print a secret still
 * runs output-filtered (`command` is the wrapper then, null to run it as typed). Codex has no `ask`
 * (it marks the hook failed and runs the tool), so there it is a deny that sends the agent to the person.
 */
function askFirst(toolInput, command, reason) {
  if (HARNESS === 'codex') deny(`${reason}\n\n${CODEX_ASK}`)
  respond({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'ask',
      permissionDecisionReason: reason,
      ...(command ? { updatedInput: { ...toolInput, command } } : {}),
    },
  })
}

/** Where the agent should go instead, appended to every denial. */
const SANCTIONED = CONFIG.secretCommands.length
  ? [
      '',
      'Sanctioned ways to do what you were trying to do — none of them reveal a value:',
      `  ${SECRET} ls [--project P --config C]   list secret NAMES`,
      `  ${SECRET} check NAME                    exists? non-empty? length + fingerprint`,
      `  ${SECRET} fingerprint NAME              stable sha256 prefix, to compare two envs`,
      `  ${SECRET} run -- <command>              inject into a child process, report only exit status`,
      `  ${SECRET} verify <NAME> --as cloudflare|slack|pulumi|github`,
      '                                                              actually call the provider and report valid/invalid',
      '',
      'If none of those answer your question, say so and ask the user — do not work around this.',
    ].join('\n')
  : '\nInject secrets into a process by name instead of printing them. If that is not enough, ask the user — do not work around this.'

// Everything below runs inside a try/catch: any unexpected internal error must DENY,
// never fall through. (Claude Code itself fails OPEN when a hook crashes or cannot be
// executed at all — verified by live test — so this is the only failure we can close.)
try {
  let event
  try {
    event = JSON.parse(readFileSync(0, 'utf8'))
  } catch {
    deny('secret-guard: could not parse the hook payload, so the call is denied (fail-closed).' + SANCTIONED)
  }

  const toolName = event.tool_name
  const toolInput = event.tool_input ?? {}

  // ------------------------------------------- Codex apply_patch (the patch text in `command`)
  // Codex names it apply_patch; an Edit/Write matcher selects it too, so a patch under either name counts.
  if (toolName === 'apply_patch' || (HARNESS === 'codex' && WRITE_TOOLS.has(toolName) && typeof toolInput.command === 'string')) {
    const patch = typeof toolInput.command === 'string' ? toolInput.command : typeof toolInput.patch === 'string' ? toolInput.patch : typeof toolInput.input === 'string' ? toolInput.input : null
    if (patch === null) deny('secret-guard: could not read the apply_patch text, so the call is denied (fail-closed).')
    for (const f of parsePatch(patch)) checkFileWrite(toolName, f.path, [f.added], [f.added], eventCwd(event), null, { before: f.removed, after: f.added })
    pass()
  }

  // ---------------------------------------------------------------- file-writing tools
  if (WRITE_TOOLS.has(toolName)) {
    const target = [toolInput.file_path, toolInput.notebook_path].find((p) => typeof p === 'string' && p)
    const written = [...WRITE_FIELDS.map((f) => toolInput[f]), ...(Array.isArray(toolInput.edits) ? toolInput.edits.map((e) => e?.new_string) : [])]
    checkFileWrite(toolName, target, written, WRITE_FIELDS.map((f) => toolInput[f]), eventCwd(event), toolInput)
    pass()
  }

  // ------------------------------------------------- credential stores via the file tools
  if (READ_TOOLS.has(toolName)) {
    const cwd = typeof event.cwd === 'string' ? event.cwd : process.cwd()
    const str = (v) => (typeof v === 'string' && v ? v : null)
    const base = str(toolInput.path) ?? cwd
    const candidates = [toolInput.file_path, toolInput.path, toolInput.notebook_path].map(str).filter(Boolean)
    // Glob's pattern (and Grep's glob filter) is a path pattern under `path`.
    for (const g of [toolName === 'Glob' ? toolInput.pattern : null, toolInput.glob].map(str).filter(Boolean)) {
      candidates.push(g.startsWith('/') || g.startsWith('~') || g.startsWith('$HOME') ? g : `${base.replace(/\/+$/, '')}/${g}`)
    }
    checkZone(toolName, candidates, cwd)
    if (toolName === 'Grep' || toolName === 'Glob') checkZone(toolName, [base], cwd, { ancestor: true })
    let target = candidates.find((p) => credentialScope(p, cwd) === 'inside')
    // Grep reads file contents: searching the home dir (or ~/.config, ~/Library) reads the stores too.
    if (!target && toolName === 'Grep' && credentialScope(base, cwd) === 'ancestor') target = base
    if (target) {
      deny(
        `agent-guard: blocked (credential-store) — ${target} holds the human's logins (Doppler, Pulumi, gh, wrangler, AWS). ` +
          (CONFIG.credAuditCommands[0] ? `Run \`${CONFIG.credAuditCommands[0]}\` for identities and scopes without values, or ask the human.` : 'Ask the human.'),
      )
    }
    pass()
  }

  // ---------------------------------------------------------------- connector (MCP) tools
  if (typeof toolName === 'string' && toolName.startsWith('mcp__')) {
    const mcpCwd = typeof event.cwd === 'string' ? event.cwd : process.cwd()
    const access = checkMcpAccess(toolName)
    if (access) deny(agentGuardReason(access))
    const found = checkMcp(toolName, toolInput)
    if (found?.decision === 'deny') deny(agentGuardReason(found))
    if (found?.decision === 'ask') {
      const prompt = askPrompt(found.asks, { run: ghRead, cwd: mcpCwd, gates: loadGates(process.env.CLAUDE_PROJECT_DIR || mcpCwd) })
      if (prompt) askFirst(toolInput, null, prompt)
    }
    pass()
  }

  const codexShell = HARNESS === 'codex' && CODEX_SHELL_TOOLS.has(toolName)
  const typed = HARNESS === 'codex' && CODEX_STDIN_TOOLS.has(toolName)
  if (toolName !== 'Bash' && !codexShell && !typed) pass()

  let command
  if (typed) {
    command = typeof toolInput.chars === 'string' ? toolInput.chars : typeof toolInput.input === 'string' ? toolInput.input : null
    if (command === null) deny('secret-guard: could not read the text sent to the running process, so the call is denied (fail-closed).')
  } else {
    command = HARNESS === 'codex' ? shellCommandOf(toolInput) : typeof toolInput.command === 'string' ? toolInput.command : ''
    // Codex: a shell call whose command the guard can't find (a new payload shape) is denied, not waved through
    if (command === null) deny(`secret-guard: could not read the command of this ${toolName} call, so it is denied (fail-closed). Report the payload shape; don't retry another way.`)
  }
  if (!command.trim()) pass()

  // Already wrapped by this hook (a re-entrant rewrite would nest filters): check the original
  // command inside, then wrap it once. Only the exact wrapper around OUR runner counts — a pasted
  // `# __SECRET_GUARD__` comment must not skip the checks (it used to).
  const inner = unwrap(command, { node: process.execPath, runner: RUNNER })
  if (inner !== null) command = inner

  // ------------------------------- 0. agent guard: settings/prod/credentials (deny); merges etc. (ask)
  const cwd = typeof event.cwd === 'string' ? event.cwd : process.cwd()
  const verdict = checkCommand(command, {
    cwd,
    git: gitRead,
    ...loadPlatformContext(process.env.CLAUDE_PROJECT_DIR || event.cwd || process.cwd()),
  })
  if (verdict?.decision === 'deny') deny(agentGuardReason(verdict))

  // ------------------------------------------------- 1. a value is already in the command
  const inCommand = findStructural(command)
  if (inCommand.length > 0) {
    deny(
      `secret-guard: this command contains a literal credential value of type ` +
        `${inCommand.map((h) => h.cls).join(', ')} written out in the command text itself. ` +
        `The command text is recorded verbatim in the session transcript, so running it would persist the ` +
        `value even though its output is filtered. Treat that credential as compromised if it is real, and ` +
        `pass it by reference instead of by value.` +
        SANCTIONED,
    )
  }

  // ------------------------------------------------------------- 2. value-revealing shapes
  // Matched per command segment, so the string appearing inside a quoted argument (a
  // grep pattern, an echo, a prompt passed to another CLI) is a mention, not an invocation.
  const segments = commandSegments(command)
  for (const rule of REVEAL_SHAPES) {
    if (segments.some((seg) => rule.re.test(seg))) {
      deny(`secret-guard: blocked — \`${rule.id}\` ${rule.why}.` + SANCTIONED)
    }
  }

  for (const rule of UNWRAPPABLE) {
    if (rule.re.test(command)) {
      deny(`secret-guard: blocked — ${rule.why}. Instead: ${rule.instead}.`)
    }
  }

  // ------------------------------------------------------------------ 3. wrap the output
  // Only a command that can print a secret (lib/filter.mjs). The filter is content-based, so
  // pipes, subshells, heredocs, a python one-liner, curl -v and stack traces are filtered alike.
  // A call that arrives already wrapped (re-sent verbatim) runs as sent.
  const why = inner === null ? wrapReason(command, { cwd }) : null
  const wrapped = why ? buildWrapper(command, { node: process.execPath, runner: RUNNER }) : null
  // typed into a running process: the filter can't wrap it there; run it as its own command
  if (typed && (wrapped || inner !== null || verdict?.decision === 'ask')) {
    deny(`secret-guard: text typed into a running process can print a secret${why ? ` (${why})` : ''} and the output filter can't reach it there. Run it as its own shell command instead.`)
  }
  if (verdict?.decision === 'ask') {
    const prompt = askPrompt(verdict.asks, { run: ghRead, cwd, gates: loadGates(process.env.CLAUDE_PROJECT_DIR || cwd) })
    if (prompt) askFirst(toolInput, wrapped, prompt)
  }
  if (wrapped) rewrite(toolInput, wrapped, why)
  pass()
} catch (err) {
  deny(
    `secret-guard: the guard hit an internal error and therefore denied this call ` +
      `(fail-closed): ${err instanceof Error ? err.message : String(err)}. ` +
      `Report this rather than disabling the hook — see secret-guard/README.md in this plugin.` + SANCTIONED,
  )
}
