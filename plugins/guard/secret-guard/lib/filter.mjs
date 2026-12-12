/**
 * Which Bash commands still need the output filter (run-filtered.mjs), and which can run as typed.
 *
 * The rewrite into the filter costs something: in auto mode the reviewer often cannot judge the
 * wrapped call, so the agent has to send it again (#172). So the guard wraps only a command that
 * can print a secret value. Everything here is conservative: a command passes through only when
 * EVERY program it runs is on the short list below and nothing in it points at a secret. Anything
 * unknown (a script, an interpreter, `curl`, `doppler`/`secret`, a shell, a parse error) is wrapped.
 *
 * The PostToolUse hook still redacts every Bash result before the model sees it, so a pass-through
 * command that prints a credential anyway is caught there; only the terminal scrollback misses it.
 */
import { homedir, tmpdir } from 'node:os'

import { credentialScope } from './agent-guard.mjs'
import { CONFIG } from './config.mjs'
import { parse } from './shell.mjs'

/** Variables whose value is never a credential. Any other `$NAME` in a command wraps it. */
const SAFE_VARS = new Set([
  'HOME',
  'PWD',
  'OLDPWD',
  'USER',
  'LOGNAME',
  'SHELL',
  'PATH',
  'TMPDIR',
  'LANG',
  'TERM',
  'HOSTNAME',
  'CLAUDE_PROJECT_DIR',
  '?',
  '$',
  '!',
  '#',
  '@',
  '*',
  '-',
  '0',
  '1',
  '2',
  '3',
  '4',
  '5',
  '6',
  '7',
  '8',
  '9',
])

/** Reserved words that start a segment without being a program. */
const KEYWORDS = new Set([
  'do',
  'then',
  'else',
  'elif',
  'if',
  'while',
  'until',
  '!',
  '{',
  '}',
  'time',
])
const ENDERS = new Set(['done', 'fi', '}', 'esac'])

/**
 * File names that hold credentials. Matched against the last path segment of every argument and
 * redirection target that has no spaces in it (a commit message is not a path).
 */
const SECRET_NAME =
  /^(?:\.env(?:\..*)?|\.envrc|\.dev\.vars(?:\..*)?|\.netrc|\.npmrc|\.pypirc|\.pgpass|\.git-credentials|\.(?:zsh|bash|ksh)(?:rc|env|_profile|_login)|\.z(?:profile|login)|\.profile|(?:credentials?|secrets?)(?:\.(?:json|ya?ml|toml|ini|txt|env))?|kubeconfig|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?|.*\.(?:pem|key|p12|pfx|jks|keystore|tfvars|tfstate)|.*service[-_]?account.*\.json)$/i
/** Directories that hold credentials, wherever they are. */
const SECRET_DIR =
  /(?:^|\/)\.(?:ssh|kube|docker|gnupg|doppler|aws|pulumi|wrangler|cloudflared)(?:\/|$)/

/**
 * The text of a word, with the safe variables filled in (HOME, TMPDIR as their values, so a path
 * check sees them); null when part of it is a command substitution or another expansion.
 */
const literal = (word) =>
  word.every((p) => p.t === 'lit' || (p.t === 'var' && SAFE_VARS.has(p.name)))
    ? word
        .map((p) =>
          p.t === 'lit'
            ? p.v
            : p.name === 'HOME'
              ? homedir()
              : p.name === 'TMPDIR'
                ? tmpdir()
                : `$${p.name}`,
        )
        .join('')
    : null

/**
 * @param {string} text one argument or redirection target
 * @param {string} cwd
 * @param {boolean} [recursive] the program reads whole directory trees (rg): a folder that holds the
 *   credential stores (the home dir) counts too
 * @returns {string | null} why `text` points at a secret, or null
 */
function secretPath(text, cwd, recursive = false) {
  if (!text || /\s/.test(text)) return null
  for (const t of [text, text.replace(/^-[\w-]*=/, '')]) {
    const base = t.replace(/\/+$/, '').split('/').pop() ?? ''
    if (SECRET_NAME.test(base)) return `${t} is a credential file`
    if (SECRET_DIR.test(t)) return `${t} is in a credential directory`
    // a glob that can match a dotfile (`.*`, `.env*`)
    if (/^\.[^/]*[*?[]/.test(base)) return `${t} can match a dotfile such as .env`
    try {
      const scope = credentialScope(t, cwd)
      if (scope === 'inside') return `${t} is a credential store`
      if (scope === 'ancestor' && recursive) return `${t} contains the credential stores`
    } catch {
      return `${t} could not be checked`
    }
  }
  return null
}

/** Short options of one argument (`-rn` → ['r','n']); none for a long option or operand. */
const shortFlags = (a) => (/^-[A-Za-z]/.test(a) ? [...a.slice(1)] : [])
const hasFlag = (args, short, long) =>
  args.some(
    (a) =>
      shortFlags(a).some((c) => short.includes(c)) ||
      long.some((l) => a === l || a.startsWith(`${l}=`)),
  )

/** git subcommands that cannot print a credential (config, credential, remote can: a token in a URL). */
const GIT_SAFE = new Set([
  'status',
  'log',
  'diff',
  'show',
  'branch',
  'add',
  'commit',
  'push',
  'pull',
  'fetch',
  'checkout',
  'switch',
  'restore',
  'reset',
  'rev-parse',
  'merge',
  'rebase',
  'stash',
  'worktree',
  'tag',
  'ls-files',
  'blame',
  'grep',
  'cherry-pick',
  'revert',
  'mv',
  'rm',
  'describe',
  'shortlog',
  'rev-list',
  'merge-base',
  'cat-file',
  'for-each-ref',
  'symbolic-ref',
  'show-ref',
  'init',
  'apply',
  'format-patch',
  'clean',
  'check-ignore',
  'name-rev',
  'diff-tree',
  'ls-tree',
  'reflog',
  'range-diff',
  'whatchanged',
  'version',
])
/** gh commands that cannot print a credential (`gh auth status -t` can; aliases and extensions run anything). */
const GH_SAFE = new Set([
  'pr',
  'issue',
  'run',
  'workflow',
  'api',
  'repo',
  'release',
  'project',
  'label',
  'search',
  'browse',
  'status',
  'cache',
  'ruleset',
  'gist',
  'variable',
  '--version',
  'version',
  'help',
])
/** package.json scripts and nx targets that are safe to pass: checks, not deploys or `doppler run`. */
const SAFE_SCRIPT = /^(?:test|lint|typecheck|format|check|prettier|eslint)(?:[:-][\w:.-]*)?$/
const SAFE_TOOLS = new Set(['prettier', 'eslint', 'tsc', 'vitest', 'tsx-test'])

/**
 * Plain programs that pass through unless an argument points at a secret. Each entry may refuse a
 * shape that can print one anyway; return a reason to wrap, or null.
 * @type {Record<string, (args: string[]) => string | null>}
 */
const PROGRAMS = {
  ...Object.fromEntries(
    [
      'ls',
      'pwd',
      'cd',
      'echo',
      'printf',
      'true',
      'false',
      'test',
      '[',
      'sleep',
      'date',
      'wc',
      'sort',
      'uniq',
      'cut',
      'tr',
      'head',
      'tail',
      'cat',
      'sed',
      'basename',
      'dirname',
      'realpath',
      'readlink',
      'stat',
      'file',
      'du',
      'df',
      'tree',
      'mkdir',
      'touch',
      'rm',
      'rmdir',
      'cp',
      'mv',
      'ln',
      'chmod',
      'which',
      'tee',
      'column',
      'nl',
      'paste',
      'fold',
      'cmp',
      'comm',
      'shasum',
      'md5',
      'md5sum',
      'sha256sum',
      'kill',
      'wait',
      'exit',
      'prettier',
      'eslint',
      'tsc',
      'vitest',
    ].map((p) => [p, () => null]),
  ),
  grep: (a) =>
    hasFlag(a, ['r', 'R'], ['--recursive', '--dereference-recursive', '--directories'])
      ? 'grep -r reads every file, .env included'
      : null,
  egrep: (a) => PROGRAMS.grep(a),
  fgrep: (a) => PROGRAMS.grep(a),
  // rg skips hidden and gitignored files (.env) unless told otherwise
  rg: (a) =>
    hasFlag(a, ['u', '.'], ['--hidden', '--no-ignore', '--no-ignore-vcs', '--unrestricted'])
      ? 'rg with hidden/ignored files reads .env'
      : null,
  diff: (a) =>
    hasFlag(a, ['r'], ['--recursive']) ? 'diff -r reads every file, .env included' : null,
  find: (a) =>
    a.some((x) => /^-(?:exec|execdir|ok|okdir)$/.test(x)) ? 'find -exec runs other programs' : null,
  jq: (a) =>
    a.some((x) => /\benv\b|\$ENV\b|\$__loc__|input_filename/.test(x))
      ? 'jq can read the environment'
      : null,
  set: (a) =>
    a.length > 0 && a.every((x) => /^[-+]/.test(x) || /^[a-z]+$/.test(x))
      ? null
      : 'set with no options prints every variable',
  command: (a) => (a[0] === '-v' || a[0] === '-V' ? null : 'command runs another program'),
  type: () => null,
  git: (a) => {
    let i = 0
    while (i < a.length && a[i].startsWith('-')) {
      if (a[i] === '-C') i += 2
      else if (/^(?:--no-pager|-P|--git-dir=.*|--work-tree=.*|--no-optional-locks)$/.test(a[i])) i++
      else return `git ${a[i]} can change what git runs`
    }
    return GIT_SAFE.has(a[i] ?? '')
      ? null
      : `git ${a[i] ?? ''} can print a remote URL or credential`
  },
  gh: (a) => (GH_SAFE.has(a[0] ?? '') ? null : `gh ${a[0] ?? ''} can print a token`),
  herdr: (a) =>
    a.some((x) => /^(?:read|output|logs?|capture|scrollback)$/.test(x))
      ? "herdr read shows another pane's output"
      : null,
  node: (a) =>
    a[0] === '--test' || a[0] === '--version' || a[0] === '-v'
      ? a.some((x) => /^(?:-e|-p|--eval|--print|-r|--require|--import)(?:=|$)/.test(x))
        ? 'node runs inline code'
        : null
      : 'node runs a script',
  pnpm: (a) => {
    let i = 0
    while (i < a.length && a[i].startsWith('-')) {
      if (/^(?:-C|--dir|-F|--filter)$/.test(a[i])) i += 2
      else if (
        /^(?:-s|--silent|-w|--workspace-root|-r|--recursive|--reporter=.*|--filter=.*|--dir=.*)$/.test(
          a[i],
        )
      )
        i++
      else return `pnpm ${a[i]}`
    }
    const [sub, next] = [a[i], a[i + 1]]
    if (
      sub === 'test' ||
      sub === 't' ||
      sub === 'install' ||
      sub === 'i' ||
      sub === 'ls' ||
      sub === 'list' ||
      sub === 'why' ||
      sub === 'outdated' ||
      sub === '--version'
    )
      return null
    if (SAFE_SCRIPT.test(sub ?? '')) return null
    if (sub === 'run' && SAFE_SCRIPT.test(next ?? '')) return null
    if (sub === 'exec' && SAFE_TOOLS.has(next ?? '')) return null
    if (sub === 'nx' || (sub === 'exec' && next === 'nx')) {
      const rest = a.slice(sub === 'nx' ? i + 1 : i + 2)
      const verb = rest[0]
      if (
        verb === 'run' &&
        /^[\w@/.-]+:([\w:-]+)$/.test(rest[1] ?? '') &&
        SAFE_SCRIPT.test(rest[1].split(':').slice(1).join(':'))
      )
        return null
      if (
        (verb === 'run-many' || verb === 'affected') &&
        rest.some((x) => /^(?:-t|--target|--targets)(?:=|$)/.test(x))
      ) {
        const t = rest
          .map((x, k) =>
            /^(?:-t|--targets?)$/.test(x) ? rest[k + 1] : x.match(/^--targets?=(.*)$/)?.[1],
          )
          .filter(Boolean)
        if (t.length && t.every((x) => x.split(',').every((y) => SAFE_SCRIPT.test(y)))) return null
      }
      if (verb === 'show' || verb === 'graph' || verb === 'report' || verb === 'list') return null
    }
    return `pnpm ${[sub, next].filter(Boolean).join(' ')} can run a deploy or doppler run`
  },
}

/** `agent-gh git …` / `agent-gh [gh] …` / `agent-gh status`: checked like the gh or git it runs. */
function githubWrapper(a) {
  if (a[0] === 'status') return null
  if (a[0] === 'git') return PROGRAMS.git(a.slice(1))
  return PROGRAMS.gh(a[0] === 'gh' ? a.slice(1) : a)
}

/**
 * Why `command` needs the output filter, or null when it can run as typed.
 * @param {string} command
 * @param {{ cwd?: string }} [ctx]
 * @returns {string | null}
 */
export function wrapReason(command, ctx = {}) {
  try {
    return check(String(command), ctx.cwd ?? process.cwd(), 0)
  } catch (err) {
    return `could not classify it (${err instanceof Error ? err.message : String(err)})`
  }
}

function check(src, cwd, depth) {
  if (depth > 6) return 'nested too deep'
  const { commands, errors } = parse(src)
  if (errors.length) return `parse error: ${errors[0]}`
  for (const cmd of commands) {
    // expansions and substitutions anywhere in the command
    const words = [
      ...cmd.words,
      ...cmd.redirects.map((r) => r.word),
      ...(cmd.herestring ? [cmd.herestring] : []),
    ]
    for (const w of words) {
      for (const p of w) {
        if (p.t === 'var' && !SAFE_VARS.has(p.name)) return `it expands $${p.name}`
        if (p.t === 'sub') {
          const why = check(p.src, cwd, depth + 1)
          if (why) return why
        }
      }
    }
    for (const sub of cmd.heredocSubs ?? []) {
      const why = check(sub, cwd, depth + 1)
      if (why) return why
    }
    if (cmd.heredoc != null) {
      const v = [...cmd.heredoc.matchAll(/\$\{?([A-Za-z_]\w*)/g)].find((m) => !SAFE_VARS.has(m[1]))
      if (v) return `its heredoc mentions $${v[1]}`
    }
    for (const r of cmd.redirects) {
      const t = literal(r.word)
      const why = t != null && !/^&?\d+$/.test(t) ? secretPath(t, cwd) : null
      if (why) return why
    }

    const lits = cmd.words.map(literal)
    /** `FOO=bar cmd` / `FOO=$(…)`: an assignment, its value already checked above */
    const isAssignment = (w) => w[0]?.t === 'lit' && /^[A-Za-z_]\w*=/.test(w[0].v)
    let k = 0
    while (k < lits.length && (KEYWORDS.has(lits[k] ?? '') || isAssignment(cmd.words[k]))) k++
    if (k >= lits.length) continue
    if (lits[k] === 'for' || lits[k] === 'in') continue
    if (ENDERS.has(lits[k] ?? '') && k === lits.length - 1) continue
    const prog = lits[k]
    if (prog == null) return 'the program name is an expansion'
    const name = prog.replace(/^.*\//, '')
    const args = lits.slice(k + 1)
    if (args.some((a) => a == null)) return 'an argument is an expansion'
    for (const a of /** @type {string[]} */ (args)) {
      const why = secretPath(a, cwd, name === 'rg')
      if (why) return why
    }
    const rule = Object.hasOwn(PROGRAMS, name)
      ? PROGRAMS[name]
      : CONFIG.githubWrappers.includes(name)
        ? githubWrapper
        : null
    if (!rule) return `${name} is not on the pass-through list`
    const why = rule(/** @type {string[]} */ (args))
    if (why) return why
  }
  return null
}
