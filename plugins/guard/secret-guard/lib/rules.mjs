/**
 * Command-shape rules for the PreToolUse hook.
 *
 * Deliberately small. Output redaction (see redact.mjs) is the layer that actually
 * contains a value, and it is content-based, so it does not care how the agent phrased
 * the command. These rules exist only for the two cases redaction cannot reach:
 *
 *  1. The command writes a fetched value straight to a FILE or a variable, so nothing
 *     credential-shaped ever crosses the filtered stdout.
 *  2. The command's only purpose is to reveal a value, where the right answer is to send
 *     the agent to the sanctioned CLI instead of handing back a wall of «REDACTED».
 */
import { CONFIG } from './config.mjs'

/** Commands that hand back a raw credential. Denied whatever the redirection. */
const SECRET = CONFIG.secretCommands[0] ?? '<your secret helper>'

export const REVEAL_SHAPES = [
  {
    id: 'doppler-secrets-get',
    re: /\bdoppler\s+secrets\s+get\b/,
    why: 'prints a secret value',
    instead: `${SECRET} check <NAME>  (pass/fail + fingerprint)  ·  ${SECRET} run -- <cmd>  (inject into a child)`,
  },
  {
    id: 'doppler-secrets-download',
    re: /\bdoppler\s+secrets\s+download\b/,
    why: 'writes every secret value to a file',
    instead: `${SECRET} run -- <cmd>`,
  },
  {
    // `doppler secrets --project P --config C` prints the VALUES of every secret in the
    // config. Any `doppler secrets` read without --only-names prints a NAME/VALUE table,
    // so the absence of that flag is the trigger, not --json.
    id: 'doppler-secrets-table',
    re: /\bdoppler\s+secrets\b(?!\s+(?:set|delete|upload|substitute|notes)\b)(?![^|;&]*--only-names\b)/,
    why: 'prints a NAME/VALUE table of every secret',
    instead: `${SECRET} ls  (names only) — or add --only-names`,
  },
  {
    // set, delete and upload print the whole config's NAME/VALUE table after writing unless told not to.
    id: 'doppler-secrets-write-table',
    re: /\bdoppler\s+secrets\s+(?:set|delete|upload)\b(?![^|;&]*(?:--silent\b|(?<![2-9])>\s*\/dev\/null\b|\s(?:-h|--help)(?=\s|$)))/,
    why: 'prints a NAME/VALUE table of every secret in the config after writing',
    instead: 'add --silent >/dev/null 2>&1',
  },
  {
    id: 'doppler-secrets-substitute',
    re: /\bdoppler\s+secrets\s+substitute\b(?![^|;&]*\s(?:-h|--help)(?=\s|$))/,
    why: 'renders a template with secret values to stdout or a file',
    instead: `${SECRET} run -- <cmd>  (inject into a child)`,
  },
  {
    // `doppler configure --json` prints the machine-wide Doppler CLI session token.
    // Every read form of `doppler configure` can do this.
    id: 'doppler-configure-read',
    re: /\bdoppler\s+configure\b(?!\s+(?:set|unset|reset|debug)\b)/,
    why: 'prints the local Doppler CLI session token',
    instead: `${SECRET} whoami`,
  },
  {
    id: 'doppler-config-file',
    re: /\b(?:cat|less|more|head|tail|bat|strings|xxd|od)\b[^|;&]*[~/][^\s|;&]*\.doppler[^\s|;&]*/,
    why: 'reads the Doppler CLI credential store',
    instead: `${SECRET} whoami`,
  },
  {
    id: 'pulumi-show-secrets',
    re: /\bpulumi\s+(?:config|stack\s+output)\b[^|;&]*--show-secrets\b/,
    why: 'decrypts Pulumi stack secrets to stdout',
    instead: `${SECRET} check <NAME> against the Doppler source of truth`,
  },
  {
    id: 'aws-get-secret-value',
    re: /\baws\s+secretsmanager\s+get-secret-value\b/,
    why: 'prints a Secrets Manager value',
    instead: `${SECRET} run -- <cmd>`,
  },
  {
    id: 'aws-ssm-decrypt',
    re: /\baws\s+ssm\s+get-parameters?\b[^|;&]*--with-decryption\b/,
    why: 'prints a decrypted SSM parameter',
    instead: `${SECRET} run -- <cmd>`,
  },
  {
    id: 'gh-auth-token',
    re: /\bgh\s+auth\s+token\b/,
    why: 'prints the GitHub token',
    instead: 'gh auth status  (identity and scopes, no value)',
  },
  {
    id: 'op-read',
    re: /\bop\s+(?:read|item\s+get)\b/,
    why: 'prints a 1Password secret value',
    instead: `${SECRET} run -- <cmd>  (Doppler is the source of truth here)`,
  },
  {
    id: 'wrangler-secret-bulk',
    re: /\bwrangler\s+secret(?::bulk)?\s+(?:put|bulk)\b/,
    why: 'takes a secret value on the command line or stdin',
    instead:
      'store it in Doppler and sync it to Cloudflare — never pass a value to wrangler directly',
  },
  {
    id: 'env-dump',
    re: /^\s*(?:env|printenv|set|export\s+-p)\s*(?:\||>|$)/,
    why: 'dumps the whole environment, which carries injected credentials',
    instead: `printenv <ONE_NAME> (still redacted), or ${SECRET} check <NAME>`,
  },
]

/**
 * Bash builtins / shapes that make the output wrapper unsafe or useless.
 * These are denied with an explanation rather than silently left unwrapped.
 */
export const UNWRAPPABLE = [
  // (Backgrounded commands used to be denied here because the old in-shell wrapper's
  // `wait` hung on them. run-filtered.mjs exits on the child's exit instead, so
  // `sleep 20 & echo x` and `nohup … &` are fine now — verified in bash, zsh and sh.)
]

/** Tools whose payload is written to disk and so must be content-scanned. */
export const WRITE_TOOLS = new Set(['Write', 'Edit', 'NotebookEdit', 'MultiEdit'])

/** Fields on those tools that carry the content being written. */
export const WRITE_FIELDS = ['content', 'new_string', 'new_source', 'newString']

/**
 * Files a Codex apply_patch writes: `*** Add File:`, `*** Update File:` (and its `*** Move to:`) and
 * `*** Delete File:`, each with the text of its added (`+`) lines.
 * @returns {{ path: string, added: string }[]}
 */
export function parsePatch(patch) {
  const files = []
  let cur = null
  for (const line of String(patch).split('\n')) {
    const m = line.match(/^\*\*\* (Add File|Update File|Delete File|Move to): (.+)$/)
    if (m) {
      const added = m[1] === 'Move to' && cur ? cur.added : []
      const removed = m[1] === 'Move to' && cur ? cur.removed : []
      cur = { path: m[2].trim(), added, removed }
      files.push(cur)
    } else if (cur && line.startsWith('+')) cur.added.push(line.slice(1))
    else if (cur && line.startsWith('-')) cur.removed.push(line.slice(1))
  }
  return files.map((f) => ({ path: f.path, added: f.added.join('\n'), removed: f.removed.join('\n') }))
}

/**
 * Split a command line into the segments that actually start a program, so a reveal-shape
 * rule fires on an INVOCATION and not on a mention.
 *
 * Without this, `grep -rn "doppler secrets" .`, `echo "don't run that"` and any command
 * passing one of these strings as an argument all get denied — exactly the kind of
 * friction that gets a control switched off. Found the hard way: the first acceptance run
 * of the enabled guard blocked its own test harness, and then blocked the edit that would
 * have fixed it.
 *
 * Quoted spans are removed first, then the remainder is split on the operators that begin
 * a new command. Claude Code's own `Bash(cmd:*)` deny rules are prefix-anchored the same
 * way.
 *
 * Deliberate limitation: `bash -c "<reveal shape>"` hides the invocation inside quotes and
 * is NOT matched here. That is the same class as a python one-liner, and it is covered by
 * the output redactor rather than by this list.
 */
export function commandSegments(command) {
  const unquoted = dropDataHeredocs(String(command))
    .replace(/'[^']*'/g, ' ')
    .replace(/"(?:[^"\\]|\\.)*"/g, ' ')
  return unquoted
    .split(/(?:\|\||&&|[;\n|&]|\$\(|\)|`)+/)
    .map((s) => s.trim())
    .filter(Boolean)
}

/** Programs that run a heredoc body as commands: its lines stay in the segment check. */
const SHELLS = /^(?:(?:\S*\/)?(?:env\s+)?)?(?:ba|z|da|k|fi)?sh$|^(?:ssh|eval|xargs|source|\.)$/

/**
 * Remove heredoc bodies that are data: a commit message, a PR body, a file being written. Without
 * this, `git commit -F - <<EOF` with a message that QUOTES a denied command is denied, because the
 * segments split on newlines (#126). A body stays when it feeds a shell (`bash <<EOF`, `ssh host
 * <<EOF`) or the line pipes into one (`cat <<EOF | sh`); an unterminated body stays too.
 */
export function dropDataHeredocs(command) {
  const lines = command.split('\n')
  const out = []
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    out.push(line)
    const opens = [...line.matchAll(/<<-?\s*(?:'([^']+)'|"([^"]+)"|\\?([A-Za-z_][\w.-]*))/g)]
    if (!opens.length || /<<</.test(line)) continue
    const before = line
      .slice(0, opens[0].index)
      .split(/\|\||&&|[;|&(]/)
      .pop()
      .trim()
    const prog = before.split(/\s+/).find((w) => w && !/^\w+=/.test(w)) ?? ''
    const pipesToShell = /\|\s*(?:\S*\/)?(?:env\s+)?(?:ba|z|da|k)?sh\b/.test(
      line.slice(opens[0].index),
    )
    const keep = SHELLS.test(prog.replace(/^.*\//, '')) || pipesToShell
    let j = i + 1
    for (const m of opens) {
      const delim = m[1] ?? m[2] ?? m[3]
      const strip = line.slice(m.index).startsWith('<<-')
      let k = j
      while (k < lines.length && (strip ? lines[k].replace(/^\t+/, '') : lines[k]) !== delim) k++
      if (k >= lines.length) return command // unterminated: check everything
      for (let n = j; n <= k; n++) out.push(keep || n === k ? lines[n] : '')
      j = k + 1
    }
    i = j - 1
  }
  return out.join('\n')
}
