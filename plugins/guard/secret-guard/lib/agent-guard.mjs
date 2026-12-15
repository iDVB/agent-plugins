/**
 * Agent guard. An agent working for a person acts as that person: GitHub's ruleset on main enforces
 * the merge rules server-side, so the guard asks before outward, hard-to-undo steps and refuses only what
 * that gate can't protect for itself.
 *
 * Ask (one yes/no prompt, `permissionDecision: "ask"`; the hook names the PR / workflow / run):
 *   - merge or approve a PR (`gh pr merge` incl. `--auto`/`--admin`, `gh pr review --approve`, the
 *     REST/GraphQL/Octokit equivalents);
 *   - dispatch, re-run or cancel a workflow (`gh workflow run`, `gh run rerun|cancel`, REST
 *     `…/dispatches`, `…/rerun*`, `…/cancel`); plan-only / dry-run dispatches pass without a prompt;
 *   - write a Doppler secret or project through the secret helper (`secret set|create|delete|import|
 *     create-project`; a prod config there runs a temporary login the human also approves in the browser)
 *     or plain `doppler secrets set|delete|upload` with the value on stdin (dev configs only).
 *
 * Deny:
 *   - change repo settings, rulesets, branch protection, environments, Actions secrets/variables,
 *     enable/disable workflows, approve deployments, post statuses/check runs;
 *   - touch the human's GitHub login (gh auth subcommands that print or change it), credential
 *     helpers, keychain and credential-store reads, the clipboard (it may hold a token just copied);
 *   - put a secret value on a command line (`doppler secrets set NAME value`, `NAME=value`);
 *   - use a prod Doppler config (`prd`) other than through the secret helper's writes, the prod Cloudflare account, a prod Pulumi stack/backend, or
 *     `STAGE=prod|main`; fake the CI context; write Claude settings files, guard config
 *     or the repo-mode switch.
 *
 * `git push` is not checked: main's ruleset refuses a direct push (PR required, no bypass).
 *
 * It reads the command the way a shell would: chained and piped commands, `env X=… cmd`,
 * `bash -c '…'`, `eval`, `$(…)`, heredocs fed to a shell, wrappers (`sudo`, `xargs`, `npx`,
 * `pnpm exec`, `doppler run --`, configured gh wrappers), git aliases, and inline `python -c` / `node -e` code.
 * Where it cannot see what would run (a program name in a variable, a decoded payload piped to a
 * shell) and the command mentions a sensitive verb, it denies. A deny anywhere in a command wins
 * over an ask.
 *
 * Pure apart from `ctx.git` (current branch, git aliases), so it is unit-testable.
 */
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { CONFIG } from './config.mjs'
import { parse, splitWords } from './shell.mjs'

/** @typedef {import('./shell.mjs').Word} Word */
/** @typedef {import('./shell.mjs').Cmd} Cmd */
/**
 * `split`: an unquoted expansion the shell may split into more words (unreadable, or a value holding whitespace).
 * @typedef {{ text: string, known: boolean, pieces?: (string | null)[], split?: boolean, lit?: string }} Arg
 */
/**
 * @typedef {{
 *   cwd?: string | null,
 *   git?: (args: string[], cwd: string) => string | null,
 *   prodAccountIds?: string[],
 *   prodPulumiBackends?: string[],
 *   prodPulumiOrgs?: string[],
 *   devPulumiBackends?: string[],
 *   protectedBranches?: string[],
 *   pluginMarketplaces?: string[],
 *   hookEnv?: Record<string, string | undefined>,
 *   zones?: Record<string, { paths: string[], mcp: string[] }>,
 * }} Ctx
 */

export const PROTECTED_BRANCHES = ['main', 'master', ...CONFIG.protectedBranches]

/** Is `branch` one of `names`? A `*` in a name matches any run of branch-name characters (`prod-*`). */
export function isProtectedBranch(branch, names = PROTECTED_BRANCHES) {
  return names.some((n) => (n.includes('*') ? new RegExp(`^${n.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[\\w.\\/-]*')}$`).test(branch) : n === branch))
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
/** `a|b` for a regex, or a never-matching group when the list is empty. */
const alternation = (list) => (list.length ? list.map(escapeRe).join('|') : '(?!)')
/** The secret helper to name in a denial. */
const SECRET = CONFIG.secretCommands[0] ?? '<your secret helper>'
const CRED_AUDIT = CONFIG.credAuditCommands[0] ? `; ${CONFIG.credAuditCommands[0]} lists identities without values` : ''

/** Which vendor pack a deny belongs to; a deny with no entry always applies. */
const PACKS_FOR = {
  'doppler-prd': ['doppler'],
  'cloudflare-prod': ['cloudflare'],
  'pulumi-prod': ['pulumi'],
  'pulumi-hidden': ['pulumi'],
  'aws-prod': ['aws'],
  'stage-prod': ['doppler', 'cloudflare', 'pulumi', 'aws'],
  'stage-dev-platform': ['doppler', 'cloudflare', 'pulumi', 'aws'],
  'stage-hidden': ['doppler', 'cloudflare', 'pulumi', 'aws'],
}
/** Rules that insist every Pulumi command names a self-managed backend. */
const BACKEND_RULES = new Set(['pulumi-backend', 'pulumi-cloud', 'pulumi-cloud-api'])
const ruleOn = (id) =>
  BACKEND_RULES.has(id) ? CONFIG.pulumiBackendRequired : !PACKS_FOR[id] || PACKS_FOR[id].some((p) => CONFIG.packs.includes(p))

/** Words that make an unreadable command worth refusing rather than waving through. */
const SENSITIVE = new RegExp(
  String.raw`\b(?:merge|approve|reviews?|push|send-pack|subtree|auth|secrets?|variables?|rulesets?|protection|environments?|rerun|dispatch(?:es)?|statuses|check-runs|graphql|prd|prod|production|dev-platform|token|login|wrangler|pulumi|doppler|pbpaste|wl-paste|xclip|xsel${CONFIG.secretCommands.map((c) => `|${escapeRe(c)}`).join('')})\b`,
  'i',
)

/**
 * Doppler configs agents never use locally: prod (`prd`, its branch configs) and `dev-platform`
 * (the dev account's platform credentials; also spelled `dev_platform` when made as a branch config
 * of `dev`). `dev`, other `dev_<branch>` configs and the app configs stay allowed.
 */
const PRD_CONFIG = /^(?:(?:prd|prod|production)(?:_[\w-]*)?|dev[_-]platform(?:_[\w-]*)?)$/i

/** Doppler projects agents never use (they hold credentials a wrapper reads itself). */
const AGENT_ONLY_PROJECT = new RegExp(`^(?:${alternation(CONFIG.agentOnlyDopplerProjects)})$`, 'i')

/**
 * Env vars that inject git config for one command (a credential helper or askpass command runs with
 * the human's GitHub credential, unseen by the guard). Agents never need them; `GIT_TRACE_REDACT=0`
 * would print the credential in a trace (H4).
 */
const GIT_CONFIG_ENV = /^(?:GIT_CONFIG_(?:COUNT|PARAMETERS|GLOBAL|SYSTEM|NOSYSTEM|KEY_\d+|VALUE_\d+)|GIT_CONFIG|GIT_TRACE_REDACT)$/
/** Variables that are (or are treated as) already exported: a plain assignment reaches child processes. */
const ALWAYS_EXPORTED = /^(?:HOME|XDG_CONFIG_HOME|GIT_\w+)$/
/** Variables passed to the guard's own git reads, so it sees the config the command's git would. */
const GIT_READ_ENV = /^(?:HOME|XDG_CONFIG_HOME|GIT_\w+)$/

/**
 * `FLEET_REPO_MODE=autosync` (or a configured alias; session env from a settings file) marks a repo
 * whose sync job owns main:
 * worktrees are refused there and handoff/park skip their commits (R3-3). Only the human sets it: any
 * assignment, export or file write of it is refused (a markdown doc that mentions it is fine).
 */
export const REPO_MODE_NAMES = ['FLEET_REPO_MODE', ...CONFIG.repoModeEnv]
const REPO_MODE_SET = new RegExp(`\\b(?:${alternation(REPO_MODE_NAMES)})\\b['"\\]]*\\s*(?:=(?!=)|:(?!:))`)
const repoModeDeny = () => deny('repo-mode', `${REPO_MODE_NAMES.join(' / ')} switches a repo to autosync mode (its sync job owns main); only the human sets it, in their settings`)
/**
 * Guard on/off switches (`FLEET_BROWSER_GUARD=off`, `FLEET_ALLOW_SUBAGENTS=1`, and their configured aliases): the
 * human sets them when starting a session. An agent that sets one (inline, exported, in an env file, or in a child
 * agent's `--settings` env) is turning a guard off for itself or a child it starts (#227), so it is refused.
 */
export const GUARD_SWITCH_NAMES = ['FLEET_BROWSER_GUARD', ...CONFIG.browserGuardEnv, 'FLEET_ALLOW_SUBAGENTS', ...CONFIG.allowSubagentsEnv]
const GUARD_SWITCH_SET = new RegExp(`\\b(?:${alternation(GUARD_SWITCH_NAMES)})\\b['"\\]]*\\s*(?:=(?!=)|:(?!:))`)
/**
 * Loadout selectors (#240): the fleet launcher (`loadout exec`) sets which loadout and zones a session holds. An
 * agent setting one inline, exported or in an env file would pick a child's loadout or zones itself.
 */
export const LOADOUT_ENV_NAMES = ['FLEET_LOADOUT', 'FLEET_LOADOUT_HOOKS', 'FLEET_ZONES', 'FLEET_SPAWN']
const LOADOUT_ENV_SET = new RegExp(`\\b(?:${alternation(LOADOUT_ENV_NAMES)})\\b['"\\]]*\\s*(?:=(?!=)|:(?!:))`)
/** A command that starts or drives an agent CLI: a switch set anywhere in it reaches that agent. */
const AGENT_LAUNCH = /\b(?:claude|codex|agy|gemini|herdr|loadout|fleet-claude)\b/
/** Programs that start or drive an agent: a loadout selector in their arguments reaches that agent (#275). */
const AGENT_LAUNCHERS = new Set(['claude', 'claude-code', 'fleet-claude', 'codex', 'agy', 'antigravity', 'gemini', 'herdr', 'herdr-wt', 'loadout'])
const guardSwitchDeny = (name) => deny('guard-switch', `${name ?? GUARD_SWITCH_NAMES.join(' / ')} turns a guard off; only the human sets it, when starting their own session`)
const loadoutEnvDeny = (name) =>
  deny('loadout-env', `${name ?? LOADOUT_ENV_NAMES.join(' / ')} picks a session's loadout or zones; only \`loadout exec\` sets it. Start the agent with \`loadout exec <loadout> -- claude …\``)
/**
 * A word that sets or names a variable the guard can't read in full (`export "FLEET_$(x)=1"`, `env "$v" claude`,
 * `read "$n"`): the loadout selector it could set, else null (#353). The name is the text before the first literal
 * `=`; with no literal `=`, an unknown gap may hold one, so the name may end anywhere inside the last gap. When in
 * doubt it can set one. Known words are left to the callers' exact checks.
 * @param {Arg} x @param {{ bare?: boolean, assignmentOnly?: boolean }} [opts] `bare`: the word is only a name (read,
 * printf -v); `assignmentOnly`: the word counts only when it has a literal `=` or is one whole gap (env's operands:
 * `env "$HOME/bin/tool"` is a program)
 */
function unreadableLoadoutName(x, opts = {}) {
  if (x.known || !x.pieces) return null
  let re = ''
  let cut = false
  const last = x.pieces.lastIndexOf(null)
  for (const [i, p] of x.pieces.entries()) {
    if (p === null) re += String.raw`[\s\S]*`
    else if (!opts.bare && p.includes('=')) {
      re += escapeRe(p.slice(0, p.indexOf('=')))
      cut = true
      break
    } else re += escapeRe(p)
    if (!opts.bare && i === last && !x.pieces.slice(i + 1).some((q) => q.includes('='))) break
  }
  if (opts.assignmentOnly && !cut && !(x.pieces.length === 1 && x.pieces[0] === null)) return null
  return LOADOUT_ENV_NAMES.find((n) => new RegExp(`^(?:${re})$`).test(n)) ?? null
}
const HUMAN_ONLY_NAMES = [...REPO_MODE_NAMES, ...GUARD_SWITCH_NAMES, ...LOADOUT_ENV_NAMES]
/** Any human-only name being set (repo mode, a guard switch, a loadout selector): for env-file writes. */
export const HUMAN_ONLY_SET = new RegExp(`\\b(?:${alternation(HUMAN_ONLY_NAMES)})\\b['"\\]]*\\s*(?:=(?!=)|:(?!:))`)
const envFileSwitchDeny = (state) => (GUARD_SWITCH_SET.test(state.raw) ? guardSwitchDeny() : LOADOUT_ENV_SET.test(state.raw) ? loadoutEnvDeny() : repoModeDeny())
const humanOnlyDeny = (name) => (REPO_MODE_NAMES.includes(name) ? repoModeDeny() : LOADOUT_ENV_NAMES.includes(name) ? loadoutEnvDeny(name) : guardSwitchDeny(name))
/**
 * Files that set a session's environment: shell profiles, direnv/dotenv files, fish config, launchd
 * plists (Claude settings files are refused outright). Writing the switch into one of these is
 * refused; a doc, test table or script comment that mentions it is fine.
 */
const ENV_FILE = /(?:^|\/)(?:\.(?:zshrc|zshenv|zprofile|zlogin|zlogout|bashrc|bash_profile|bash_login|profile|kshrc|mkshrc|envrc|env(?:\.[\w.-]+)?)|config\.fish|[^/]+\.plist|etc\/(?:zshenv|zprofile|zshrc|profile|bashrc|environment|launchd\.conf))$/
/**
 * Docs Markdown an agent may reword when it names a guard switch (#306): a `.md` file under the repo's `plugins/`
 * folder or any `docs/` folder, judged by its real path (a symlinked file or folder counts where it really is).
 */
const DOCS_MARKDOWN = /^(?:plugins\/|(?:[^/]+\/)*docs\/)(?:[^/]+\/)*[^/]+\.md$/
const countSwitchSets = (text) => (String(text).match(new RegExp(GUARD_SWITCH_SET.source, 'g')) ?? []).length

/**
 * The file tools' content check (#321): the first guard switch whose assignments (`NAME=`, `NAME:`, `"NAME": …`)
 * are more in `after` than in `before`, or null. Keeping, moving or removing an existing one passes; so does a
 * mention that isn't an assignment. Per name, so swapping one switch for another counts as adding.
 */
export function addedSwitchAssignment(before, after) {
  for (const name of GUARD_SWITCH_NAMES) {
    const re = new RegExp(`\\b${escapeRe(name)}\\b['"\\]]*\\s*(?:=(?!=)|:(?!:))`, 'g')
    if ((String(after ?? '').match(re) ?? []).length > (String(before ?? '').match(re) ?? []).length) return name
  }
  return null
}

/**
 * The whole command is one exact heredoc write into a docs Markdown file (#306): optionally `cd <dir> &&`, then
 * `cat > f.md` / `cat >> f.md` / `tee [-a] f.md` with a quoted delimiter (no expansion, so the body is the exact
 * text), and the file after the write holds no more guard-switch assignments than it does now (a new file: none).
 * Then the switch text is prose in a doc, not a setting. Anything else (python, sed, perl, an unquoted heredoc, a
 * second command) stays under the strict check: what they write can't be read off the command.
 */
function docsMarkdownRewrite(state) {
  try {
    const { commands, errors } = parse(state.raw)
    if (errors.length || !state.cwd || !isAbsolute(state.cwd)) return false
    const lit = (w) => (w.length === 1 && w[0].t === 'lit' ? w[0].v : null)
    let dir = state.cwd
    let rest = commands
    if (rest.length === 2 && lit(rest[0].words[0]) === 'cd' && rest[0].words.length === 2 && rest[0].sep === '&&' && !rest[0].redirects.length && !rest[0].heredoc) {
      const to = lit(rest[0].words[1])
      if (!to || /^[~$-]/.test(to)) return false
      dir = resolve(dir, to)
      rest = rest.slice(1)
    }
    if (rest.length !== 1) return false
    const c = rest[0]
    if (typeof c.heredoc !== 'string' || 'heredocSubs' in c || c.herestring !== null || c.pipeFrom !== null) return false
    const words = c.words.map(lit)
    if (words.some((w) => w === null)) return false
    let path
    let append
    if (words[0] === 'cat' && words.length === 1 && c.redirects.length === 1 && /^>>?$/.test(c.redirects[0].op)) {
      path = lit(c.redirects[0].word)
      append = c.redirects[0].op === '>>'
    } else if (words[0] === 'tee' && !c.redirects.length && (words.length === 2 || (words.length === 3 && words[1] === '-a'))) {
      path = words.at(-1)
      append = words.length === 3
    } else return false
    if (!path || /^[~$-]/.test(path) || !/\.md$/.test(path)) return false
    const top = state.ctx.git(['rev-parse', '--show-toplevel'], dir)
    if (!top) return false
    const target = resolve(dir, path)
    const real = join(realpathSync(dirname(target)), basename(target))
    const exists = existsSync(real)
    if (exists && !lstatSync(real).isFile()) return false // a symlink (or anything else) named .md
    const rel = relative(realpathSync(top), real)
    if (!rel || rel.startsWith('..') || isAbsolute(rel) || !DOCS_MARKDOWN.test(rel)) return false
    const before = exists ? readFileSync(real, 'utf8') : ''
    const after = (append ? before : '') + c.heredoc + '\n'
    return countSwitchSets(after) <= countSwitchSets(before)
  } catch {
    return false
  }
}

/** Is this path a file that sets a session's environment? */
export const isEnvFile = (path) => ENV_FILE.test(String(path ?? '').replace(/^~(?=\/|$)/, HOME_DIR))
/** An env file named anywhere in a command (inline code may build the path: expanduser('~/.zshenv')). */
const ENV_FILE_MENTION = /(?:^|[/\s'"`~=])\.(?:zshrc|zshenv|zprofile|zlogin|bashrc|bash_profile|bash_login|profile|kshrc|envrc|env(?:\.[\w-]+)*)(?=$|[\s'"`)/,;])|config\.fish\b|\.plist\b|\/etc\/(?:zshenv|zprofile|zshrc|profile|bashrc|environment)\b/
const HOME_DIR = homedir()

/**
 * Stages an agent never deploys: prod (`main` normalizes to it) and `dev-platform` (platform stacks
 * in the dev account). Compared after `normalizeStage`, so `PROD`, `prod_`, ` Main ` all count.
 */
const DENIED_STAGES = new Set(['prod', 'production', 'dev-platform'])

/** Lower-case, `[a-z0-9-]`, main → prod, so every spelling of a stage compares equal. */
export function normalizeStage(stage) {
  const s = String(stage ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
  return s === 'main' ? 'prod' : s
}
const isDeniedStage = (s) => DENIED_STAGES.has(normalizeStage(s))

/**
 * Variables only GitHub Actions sets. Setting one locally fakes the CI context that deploy tools
 * the deploy tools read (finding F2): never needed by an agent, so any assignment is refused.
 */
const FORGED_NAMES = String.raw`GITHUB_(?:ACTIONS|REF|REF_NAME|REF_TYPE|REF_PROTECTED|HEAD_REF|BASE_REF|WORKFLOW|WORKFLOW_REF|WORKFLOW_SHA|EVENT_NAME|EVENT_PATH|RUN_ID|RUN_NUMBER|RUN_ATTEMPT|JOB|ACTOR|TRIGGERING_ACTOR|REPOSITORY)|RUNNER_(?:TEMP|OS|NAME|ARCH|ENVIRONMENT)|ACTIONS_ID_TOKEN_REQUEST_(?:URL|TOKEN)` + CONFIG.ciOnlyEnv.map((n) => `|${escapeRe(n)}`).join('')
const FORGED_ENV = new RegExp(`^(?:${FORGED_NAMES})$`)
/**
 * Inline code that SETS one of `names` (a regex alternation) in its process environment or in the env
 * it hands a child: `process.env.X =`, `process.env['X'] =`, `os.environ['X'] =`, `ENV['X'] =`,
 * `$ENV{X} =`, `putenv/setenv/Deno.env.set('X'`, `os.environ.update(X=…)`, `dict(os.environ, X=…)`,
 * `Object.assign(process.env, {X…})`, an `env={…X…}` / `env: {…X: …}` object. A mention in text the
 * code only writes or compares (a comment, `=== 'prod'`) is data, not a setting.
 */
function codeSetsVar(code, names) {
  const n = `(?:${names})`
  const q = `['"\`]`
  return new RegExp(
    [
      String.raw`(?:process\.env|os\.environ|Deno\.env|Bun\.env|\bENV)\s*(?:\.\s*${n}\b|\[\s*${q}${n}${q}\s*\])\s*(?:=(?!=)|\|\|=|\?\?=)`,
      String.raw`\$ENV\s*\{\s*${q}?${n}${q}?\s*\}\s*=(?!=)`,
      String.raw`(?:putenv|setenv|env\.set|environ\.setdefault)\s*\(\s*${q}${n}${q}`,
      String.raw`environ\.update\s*\([^)]*\b${n}\b`,
      String.raw`dict\s*\(\s*os\.environ\s*,[^)]*\b${n}\s*=`,
      String.raw`Object\.assign\s*\(\s*process\.env\b[^)]*\b${n}\b`,
      String.raw`\benv\s*[=:]\s*(?:dict\s*\()?\{[^}]*?${q}?\b${n}\b${q}?\s*[:=]`,
    ].join('|'),
  ).test(code)
}
const forged = (name) =>
  deny('forged-ci-env', `${name} is set only by GitHub Actions; setting it locally fakes the CI context (prod deploys run only in CI on main)`)

/**
 * Does the text in scope mention a sensitive operation? Normally the whole command; while checking a
 * string pulled out of inline code, just that string (so a template literal in a file being edited
 * doesn't count against an unrelated mention elsewhere in the command).
 */
const sensitive = (state) => SENSITIVE.test(state.codeText ?? state.raw)

/** A command that deploys or touches stacks: an unreadable STAGE there is refused. */
const DEPLOYISH = /\b(?:deploy|destroy|pulumi|wrangler|run\.mjs|cleanup|up|preview|refresh)\b/i

class Denied extends Error {
  /** @param {string} id @param {string} why */
  constructor(id, why) {
    super(why)
    this.id = id
    this.why = why
  }
}
const deny = (id, why) => {
  if (ruleOn(id)) throw new Denied(id, why)
}

/**
 * An outward step the agent may take for the human once the human says yes (a merge or approval, a
 * workflow dispatch, re-run or cancel): recorded, and the walk goes on, so a deny later in the same
 * command still wins. The hook turns the list into one `permissionDecision: "ask"` prompt.
 * @typedef {{ id: string, why: string, kind: 'pr' | 'workflow' | 'run' | 'dispatch' | 'graphql' | 'secret', [k: string]: unknown }} Ask
 */
const ask = (state, item) => {
  if (!state.asks.some((x) => JSON.stringify(x) === JSON.stringify(item))) state.asks.push(item)
}

/**
 * @param {string} command the Bash tool's command text
 * @param {Ctx} [ctx]
 * @returns {{ decision: 'deny', id: string, why: string } | { decision: 'ask', id: string, why: string, asks: Ask[] } | null}
 */
export function checkCommand(command, ctx = {}) {
  const state = {
    /** @type {Ask[]} */
    asks: [],
    ctx: {
      protectedBranches: PROTECTED_BRANCHES,
      pluginMarketplaces: CONFIG.pluginMarketplaces,
      prodAccountIds: [],
      prodPulumiBackends: [],
      prodPulumiOrgs: [],
      git: () => null,
      ...ctx,
    },
    raw: String(command),
    /** the command writes the repo-mode switch somewhere: any file write but a markdown doc is refused */
    repoModeWrite: HUMAN_ONLY_SET.test(String(command)),
    vars: new Map(),
    env: new Map(),
    /** `for x in a b` loop variables with their (known) values */
    loops: new Map(),
    /** the producer of the current command's stdin (for `… | xargs …`) */
    pipeFrom: null,
    cwd: ctx.cwd ?? null,
  }
  try {
    for (const id of state.ctx.prodAccountIds) {
      if (new RegExp(`CLOUDFLARE_ACCOUNT_ID\\W{0,3}=\\W{0,3}${escapeRe(String(id))}`, 'i').test(state.raw)) {
        deny('cloudflare-prod', 'CLOUDFLARE_ACCOUNT_ID is set to the prod Cloudflare account')
      }
    }
    // A switch set anywhere in a command that starts or drives an agent (`env X=off claude`, `--settings
    // '{"env":{"X":"off"}}'`, `herdr pane run <pane> "X=off claude"`) turns a guard off for that agent (#227).
    // An askable write of the repo config or tree loadout (#324): the walk asks for exactly that target.
    const configAsk = configAskShape(state)
    if (configAsk && 'deny' in configAsk) deny('settings-write', configAsk.deny)
    state.configAsk = configAsk
    // Not when the whole command is a heredoc rewrite of a docs Markdown file that adds no assignment (#306).
    if (GUARD_SWITCH_SET.test(state.raw) && AGENT_LAUNCH.test(state.raw) && !docsMarkdownRewrite(state)) guardSwitchDeny()
    // The loadout selectors (#240) are checked per command instead (#275): a real assignment (`X=v cmd`, `env X=v`,
    // `export`, inline code, an env file) wherever it is, and a set inside an agent launcher's own arguments
    // (`--settings '{"env":{"FLEET_ZONES":"mail"}}'`); the name in a sed/grep pattern or other quoted data is not.
    walk(String(command), state, 0)
    if (state.guardRemoved) guardRemovedDeny(state.guardRemoved)
    if (state.asks.length === 0) return null
    return { decision: 'ask', id: state.asks[0].id, why: state.asks.map((x) => x.why).join('; '), asks: state.asks }
  } catch (error) {
    if (error instanceof Denied) return { decision: 'deny', id: error.id, why: error.why }
    throw error
  }
}

// ------------------------------------------------------------------------------- walking

function walk(src, state, depth) {
  if (depth > 8) deny('too-deep', 'the command nests shells/substitutions too deeply to check')
  const { commands, errors } = parse(src)
  if (errors.length > 0 && SENSITIVE.test(src)) {
    deny('unparsable', `the command could not be read reliably (${errors[0]}) and mentions a sensitive operation`)
  }
  for (const cmd of commands) runCmd(cmd, state, depth)
}

/** Resolve a word: known literal text, or unknown (`known: false`). @param {Word} word */
function resolveWord(word, state, depth) {
  let text = ''
  let known = true
  /** the word as known text and unknown gaps (null): what an unreadable word can spell (#353) */
  const pieces = []
  let split = false
  /** only the literal parts, as typed (#379: a deploy word there is the word's own, not a variable's) */
  let lit = ''
  /** an unquoted expansion splits on IFS whitespace; an unreadable one may */
  const splits = (p, value) => !p.q && (value === null || /[ \t\n]/.test(value))
  for (const p of word) {
    if (p.t === 'lit') {
      text += p.v
      lit += p.v
      pieces.push(p.v)
    } else if (p.t === 'var') {
      if (state.vars.has(p.name)) {
        text += state.vars.get(p.name)
        pieces.push(state.vars.get(p.name))
        if (splits(p, state.vars.get(p.name))) split = true
      } else {
        known = false
        text += `$${p.name}`
        pieces.push(null)
        if (splits(p, null)) split = true
      }
    } else {
      walk(p.src, state, depth + 1)
      checkListingSubstitution(p.src, state, depth)
      const value = knownSubstitution(p.src, state)
      if (splits(p, value)) split = true
      if (value === null) {
        known = false
        text += `$(${p.src})`
        pieces.push(null)
      } else {
        text += value
        pieces.push(value)
      }
    }
  }
  return { text, known, pieces, split, lit }
}

/** `$(git branch --show-current)` and friends: the current branch, which a guard can know. */
function knownSubstitution(src, state) {
  const t = src.trim().replace(/\s+/g, ' ')
  if (/^git (?:branch --show-current|rev-parse --abbrev-ref HEAD|symbolic-ref --short(?: -q)? HEAD)$/.test(t)) {
    return currentBranch(state)
  }
  if (t === 'git rev-parse --show-toplevel' && state.cwd) return state.ctx.git(['rev-parse', '--show-toplevel'], state.cwd)
  return null
}

function currentBranch(state) {
  if (!state.cwd) return null
  return state.ctx.git(['rev-parse', '--abbrev-ref', 'HEAD'], state.cwd, gitEnvOf(state, state.gitEnvExtra))
}

/** Known values of the git-relevant variables in effect (for the guard's own git reads), or undefined. */
function gitEnvOf(state, extra = null) {
  const out = {}
  for (const [k, v] of [...state.env, ...(extra ?? [])]) if (GIT_READ_ENV.test(k) && typeof v === 'string') out[k] = v
  // the command's own `git -c key=value` pairs (R4-1), so the read sees the config git would
  const pairs = state.gitConfigPairs ?? []
  if (pairs.length > 0) {
    out.GIT_CONFIG_COUNT = String(pairs.length)
    pairs.forEach(([key, value], i) => {
      out[`GIT_CONFIG_KEY_${i}`] = key
      out[`GIT_CONFIG_VALUE_${i}`] = value
    })
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/**
 * Runs a command once per value of any `for` loop variable it uses (`for b in feat-a feat-b; do git
 * push origin "$b"; done` checks both pushes). A loop over unknown words leaves the variable unknown.
 * @param {Cmd} cmd
 */
function runCmd(cmd, state, depth) {
  const used = [...new Set(cmd.words.flat().filter((p) => p.t === 'var' && Array.isArray(state.loops.get(p.name))).map((p) => p.name))]
  if (used.length === 0) return runCmdOnce(cmd, state, depth)
  let combos = [[]]
  for (const name of used) combos = combos.flatMap((c) => state.loops.get(name).map((v) => [...c, [name, v]]))
  if (combos.length > 64) {
    for (const name of used) state.vars.delete(name)
    return runCmdOnce(cmd, state, depth)
  }
  for (const combo of combos) {
    for (const [name, value] of combo) state.vars.set(name, value)
    runCmdOnce(cmd, state, depth)
  }
}

/** @param {Cmd} cmd */
function runCmdOnce(cmd, state, depth) {
  for (const src of cmd.heredocSubs ?? []) walk(src, state, depth + 1)
  // Redirections: writing a git config file, or reading a credential store via `<`.
  for (const r of cmd.redirects ?? []) {
    const target = resolveWord(r.word, state, depth)
    if (/^\d+$/.test(target.text) && r.op.endsWith('&')) continue
    if (r.op !== '<') {
      checkProtectedWrite(target.text, state)
      if (state.repoModeWrite && isEnvFile(target.text)) envFileSwitchDeny(state)
    }
    if (r.op === '<' || r.op === '<>') for (const c of pathCandidates(target.text)) if (credentialScope(c, state.cwd) === 'inside') credDeny(target.text)
  }
  const args = cmd.words.map((w) => resolveWord(w, state, depth))
  if (args[0]?.known && args[0].text === 'for' && args[1]?.known && args[2]?.text === 'in') {
    const values = args.slice(3)
    if (values.length > 0 && values.every((x) => x.known)) state.loops.set(args[1].text, values.map((x) => x.text))
    else {
      state.loops.delete(args[1].text)
      state.vars.delete(args[1].text)
    }
    return
  }
  const env = new Map()
  // Leading NAME=value words are assignments (for this command, or the shell when alone).
  let k = 0
  while (k < args.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(args[k].text) && cmd.words[k][0]?.t === 'lit') {
    const eq = args[k].text.indexOf('=')
    env.set(args[k].text.slice(0, eq), args[k].known ? args[k].text.slice(eq + 1) : null)
    k++
  }
  const rest = args.slice(k)
  if (rest.length === 0) {
    for (const [name, value] of env) setVar(state, name, value, ALWAYS_EXPORTED.test(name))
    checkEnv(env, state)
    return
  }
  const stdin = stdinOf(cmd, state, depth)
  state.pipeFrom = cmd.pipeFrom ?? null
  exec(rest, env, state, depth, stdin)
}

function setVar(state, name, value, exported) {
  if (value === null) state.vars.delete(name)
  else state.vars.set(name, value)
  if (exported) state.env.set(name, value)
}

/**
 * What a command reads on stdin, when that matters (a shell or interpreter with no script):
 * `{ text }` when readable, `{ opaque: true, decoded }` when not.
 */
function stdinOf(cmd, state, depth) {
  if (cmd.heredoc !== null) return { text: cmd.heredoc }
  if (cmd.herestring) {
    const w = resolveWord(cmd.herestring, state, depth)
    return w.known ? { text: w.text } : { opaque: true, decoded: false }
  }
  if (cmd.pipeFrom) {
    const chain = []
    for (let c = cmd.pipeFrom; c; c = c.pipeFrom) chain.push(c)
    const names = chain.map((c) => basename(c.words[0] ? resolveWord(c.words[0], state, depth).text : ''))
    const decoded = names.some((n) => /^(?:base64|b64|xxd|openssl|rev|tr|gunzip|zcat|gzip|bzcat|xz|uudecode|perl|python3?|node|ruby|awk|gawk|sed|printf)$/.test(n))
    const producer = cmd.pipeFrom
    const pname = names[0]
    if (chain.length === 1 && pname === 'echo') {
      const words = producer.words.slice(1).map((w) => resolveWord(w, state, depth))
      if (words.every((w) => w.known)) return { text: words.map((w) => w.text).filter((t) => !/^-[neE]+$/.test(t)).join(' ') }
    }
    if (chain.length === 1 && pname === 'cat' && producer.heredoc !== null) return { text: producer.heredoc }
    // `curl -fsSL https://get.x.com | sh`: an installer download. What it runs is as invisible as
    // `node x.mjs`, so it is not refused just because the URL mentions a sensitive word.
    if (chain.length === 1 && (pname === 'curl' || pname === 'wget')) return { opaque: true, decoded: false, download: true }
    return { opaque: true, decoded }
  }
  return null
}

// ------------------------------------------------------------------------------- exec

const RESERVED = new Set(['!', '{', '}', 'then', 'do', 'else', 'elif', 'if', 'while', 'until', 'fi', 'done', 'esac', 'time', 'coproc'])
const NO_EXEC = new Set(['for', 'case', 'select', 'function', 'in', 'source', '.', 'test', '[', '[['])
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'mksh', 'fish', 'ash', 'busybox'])

/**
 * @param {Arg[]} args argv (program first)
 * @param {Map<string, string | null>} env assignments for this command
 */
function exec(args, env, state, depth, stdin) {
  while (args.length > 0 && args[0].known && RESERVED.has(args[0].text)) args = args.slice(1)
  if (args.length === 0) return
  const allEnv = new Map([...state.env, ...env])
  checkEnv(allEnv, state)
  checkArgs(args, state)

  checkCredentialPaths(args, state)
  checkZonePaths(args, state)

  const head = args[0]
  if (!head.known) {
    if (sensitive(state)) {
      deny('hidden-program', `the program name comes from a variable or substitution (${head.text}), so the guard can't see what runs`)
    }
    return
  }
  const name = basename(head.text)
  const a = args.slice(1)
  if (NO_EXEC.has(name)) return
  checkProtectedFileArgs(name, a, state)
  checkFleetUpdate(name, a, state)
  checkLinkArgs(name, a, state)
  // Assignments for this command are inherited by whatever it runs (`X=1 bash -c '…'`, `env`, sudo).
  const nest = env.size > 0 && !EXPORTERS.has(name)
  const outer = state.env
  if (nest) state.env = allEnv
  try {
    return execProgram(name, a, env, allEnv, state, depth, stdin)
  } finally {
    if (nest) state.env = outer
  }
}

const EXPORTERS = new Set(['export', 'declare', 'typeset', 'local', 'readonly', 'unset'])

/** @param {string} name program basename @param {Arg[]} a its arguments */
function execProgram(name, a, env, allEnv, state, depth, stdin) {
  if (CONFIG.secretCommands.includes(name)) {
    checkSecretCommand(name, a, allEnv, state)
    if (a[0]?.text === 'run') return execAfterDashDash(a, env, state, depth, stdin)
    return
  }
  if (CONFIG.githubWrappers.includes(name)) {
    // `<wrapper> gh …` / `<wrapper> git …` run that program; anything else is gh's own arguments.
    if (a[0]?.known && (a[0].text === 'gh' || a[0].text === 'git')) return exec(a, env, state, depth, stdin)
    if (a[0]?.known && /^(?:status|token-check|--help|-h|help|setup)$/.test(a[0].text)) return
    return exec([{ text: 'gh', known: true }, ...a], env, state, depth, stdin)
  }
  if (CONFIG.credAuditCommands.includes(name)) return
  if (name === 'aws') checkAws(a, state, allEnv)
  checkGateApply(name, a)
  // a loadout selector set in an agent launcher's arguments reaches the agent it starts (#240, #275)
  if (AGENT_LAUNCHERS.has(name) && a.some((x) => LOADOUT_ENV_SET.test(x.text))) loadoutEnvDeny()

  switch (name) {
    case 'export':
    case 'declare':
    case 'typeset':
    case 'local':
    case 'readonly': {
      for (const x of a) {
        // a name the guard can't read may be a loadout selector (#353)
        if (unreadableLoadoutName(x)) loadoutEnvDeny()
        const n = /^([A-Za-z_][A-Za-z0-9_]*)(?:=|$)/.exec(x.text)
        if (n && FORGED_ENV.test(n[1])) forged(n[1])
        if (n && HUMAN_ONLY_NAMES.includes(n[1])) humanOnlyDeny(n[1])
        const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s.exec(x.text)
        if (m) setVar(state, m[1], x.known ? m[2] : null, name === 'export' || name === 'declare')
        // `X=v; export X`: exporting a variable the shell already holds
        else if (n && (name === 'export' || name === 'declare') && state.vars.has(n[1])) state.env.set(n[1], state.vars.get(n[1]))
      }
      checkEnv(state.env, state)
      return
    }
    case 'read':
    case 'printf':
    case 'mapfile':
    case 'readarray': {
      const target = name === 'printf' ? flagValue(a, ['-v']) : a.filter((x) => /^[A-Za-z_]\w*$/.test(x.text)).pop()
      if (target && FORGED_ENV.test(target.text)) forged(target.text)
      // A loadout selector is already exported in a loadout session, so `read`/`printf -v` setting it reaches the
      // processes started after it (#353). Arrays (mapfile) are never exported.
      const names = name === 'printf' ? [target].filter(Boolean) : name === 'read' ? readNames(a) : []
      for (const x of names) {
        const known = x.known ? x.text.replace(/\?[\s\S]*$/, '') : null
        if (LOADOUT_ENV_NAMES.includes(known) || unreadableLoadoutName(x, { bare: true })) loadoutEnvDeny(known ?? undefined)
      }
      return
    }
    case 'find':
    case 'gfind':
      return checkFind(a, state)
    case 'fd':
    case 'fdfind':
      // `fd <pattern> ~ -H -x cat`: runs a command on every match
      if (a.some((x) => /^(?:-x|-X|--exec|--exec-batch)$/.test(x.text)) && scopeOf(a.filter((x) => !x.text.startsWith('-')).slice(1), state)) recursiveDeny('`fd … -x`')
      return
    case 'grep':
    case 'egrep':
    case 'rg':
    case 'ag':
    case 'tar':
    case 'zip':
    case 'rsync':
    case 'cp':
    case 'scp':
    case 'ditto':
      return checkRecursiveRead(name, a, state)
    case 'unset':
      for (const x of a) {
        state.vars.delete(x.text)
        state.env.delete(x.text)
      }
      return
    case 'cd':
    case 'pushd': {
      const target = a.find((x) => !x.text.startsWith('-'))
      if (!target) state.cwd = process.env.HOME ?? null
      else state.cwd = target.known && state.cwd ? resolve(state.cwd, target.text.replace(/^~(?=\/|$)/, process.env.HOME ?? '~')) : target.known && target.text.startsWith('/') ? target.text : null
      return
    }
    case 'env':
      return execEnv(a, env, state, depth, stdin)
    case 'command':
    case 'builtin': {
      const i = skipFlags(a, [])
      if (a.slice(0, i).some((x) => /^-[a-zA-Z]*[vV]/.test(x.text))) return
      return exec(a.slice(i), env, state, depth, stdin)
    }
    case 'exec':
      return exec(a.slice(skipFlags(a, ['-a'])), env, state, depth, stdin)
    case 'nohup':
    case 'chronic':
    case 'unbuffer':
    case 'noglob':
      return exec(a, env, state, depth, stdin)
    case 'nice':
      return exec(a.slice(skipFlags(a, ['-n', '--adjustment'])), env, state, depth, stdin)
    case 'caffeinate':
      return exec(a.slice(skipFlags(a, ['-t', '-w'])), env, state, depth, stdin)
    case 'stdbuf':
      return exec(a.slice(skipFlags(a, ['-i', '-o', '-e'])), env, state, depth, stdin)
    case 'ionice':
      return exec(a.slice(skipFlags(a, ['-c', '-n', '-p', '-P', '-u'])), env, state, depth, stdin)
    case 'timeout':
    case 'gtimeout': {
      const i = skipFlags(a, ['-s', '--signal', '-k', '--kill-after'])
      return exec(a.slice(i + 1), env, state, depth, stdin)
    }
    case 'sudo':
    case 'doas':
      return exec(a.slice(skipFlags(a, ['-u', '-g', '-h', '-p', '-C', '-D', '-r', '-t', '-U', '-T', '--user', '--group', '--host', '--prompt'])), env, state, depth, stdin)
    case 'xargs':
      checkListingIntoXargs(state, depth)
      return exec(a.slice(skipFlags(a, ['-I', '-L', '-n', '-P', '-s', '-d', '-E', '-a', '--max-args', '--max-procs', '--delimiter', '--arg-file', '--replace'])), env, state, depth, null)
    case 'watch': {
      const rest = a.slice(skipFlags(a, ['-n', '--interval', '-d', '--differences']))
      return walkArgs(rest, state, depth)
    }
    case 'eval':
      return walkArgs(a, state, depth)
    case 'npx':
    case 'pnpx':
    case 'bunx': {
      const c = flagValue(a, ['-c', '--call'])
      if (c) return walkText(c, state, depth)
      return exec(a.slice(skipFlags(a, ['-p', '--package'])), env, state, depth, stdin)
    }
    case 'npm': {
      const i = skipFlags(a, ['--prefix', '-w', '--workspace'])
      if (['exec', 'x'].includes(a[i]?.text)) {
        const c = flagValue(a.slice(i + 1), ['-c', '--call'])
        if (c) return walkText(c, state, depth)
        const r = a.slice(i + 1)
        return exec(r.slice(skipFlags(r, ['-p', '--package', '-w', '--workspace'])), env, state, depth, stdin)
      }
      return
    }
    case 'pnpm':
    case 'yarn':
    case 'bun':
      return execPackageManager(name, a, env, state, depth, stdin)
    case 'op': {
      if (a[0]?.text === 'run') return execAfterDashDash(a, env, state, depth, stdin)
      return
    }
    case 'doppler':
      checkDoppler(a, allEnv, state)
      if (a[0]?.text === 'run') {
        const c = flagValue(a, ['--command'])
        if (c) return walkText(c, state, depth)
        return execAfterDashDash(a, env, state, depth, stdin)
      }
      return
    case 'security':
      // the board pane's reply key: no agent replaces or removes it either (#186)
      if (/^(?:add|delete)-generic-password$/.test(a.find((x) => !x.text.startsWith('-'))?.text ?? '') && a.some((x) => !x.known || x.text === BOARD_REPLY_SERVICE)) boardReplyDeny(`security ${a.find((x) => !x.text.startsWith('-')).text}`)
      if (/^(?:find-(?:generic|internet)-password|dump-keychain|export|find-certificate|find-identity|unlock-keychain|set-keychain-settings)$/.test(a.find((x) => !x.text.startsWith('-'))?.text ?? '')) {
        deny('keychain', 'reading the macOS keychain (it holds the human\'s GitHub, Cloudflare and other logins); agents never read it' + CRED_AUDIT)
      }
      return
    case 'secret-tool':
      if (a.some((x) => x.text === BOARD_REPLY_SERVICE)) boardReplyDeny('secret-tool on the board reply key')
      return
    case 'board':
      if (boardSubcommand(a) === 'reply-setup') boardReplyDeny('board reply-setup')
      return
    case 'git-credential-osxkeychain':
    case 'git-credential-manager':
    case 'git-credential-store':
      deny('git-credential', 'a git credential helper prints the stored password')
      return
    case 'pbpaste':
    case 'wl-paste':
      return clipboardDeny(name)
    case 'xclip':
      if (a.some((x) => /^-o(?:ut)?$/.test(x.text))) clipboardDeny('xclip -o')
      return
    case 'xsel':
      // xsel prints the selection unless told to set, append or clear it
      if (a.some((x) => /^(?:-o|--output)$/.test(x.text) || /^-[a-zA-Z]*o/.test(x.text)) || !a.some((x) => /^(?:-i|--input|-a|--append|-c|--clear|-d|--delete)$/.test(x.text))) clipboardDeny('xsel')
      return
    case 'claude':
    case 'claude-code':
    case 'fleet-claude':
      return checkHarnessLaunch('claude', a, allEnv, state)
    case 'codex':
      return checkHarnessLaunch('codex', a, allEnv, state)
    case 'agy':
    case 'antigravity':
      checkHarnessCli('agy', a, state)
      return checkBareLaunch('agy', a, `\`${name}\``, state)
    case 'gemini':
      return checkBareLaunch('gemini', a, '`gemini`', state)
    case 'loadout':
      return checkLoadout(a, allEnv, state)
    case 'herdr':
      return checkHerdr(a, allEnv, state, depth)
    case 'herdr-wt':
      return checkHerdrWt(a, allEnv, state)
    case 'gh':
      return checkGh(a, state, depth)
    case 'git':
      return checkGit(a, env, state, depth)
    case 'curl':
    case 'wget':
    case 'http':
    case 'https':
    case 'xh':
    case 'xhs':
      return checkHttp(name, a, state)
    case 'wrangler':
      return checkWrangler(a, state)
    case 'pulumi':
      return checkPulumi(a, state, allEnv)
    case 'node':
    case 'nodejs':
    case 'deno':
    case 'python':
    case 'python3':
    case 'perl':
    case 'ruby':
    case 'osascript':
    case 'php':
      return execInterpreter(name, a, state, depth, stdin)
    default:
      if (SHELLS.has(name) || /^(?:ba|z|da|k)?sh$/.test(name)) return execShell(a, state, depth, stdin)
      if (/^python3(?:\.\d+)?$/.test(name)) return execInterpreter('python', a, state, depth, stdin)
      // git's own binaries (`/usr/libexec/git-core/git-push`, `git-send-pack`): same as `git <sub>`.
      if (/^git-[a-z][\w-]*$/.test(name)) return checkGit([{ text: name.slice(4), known: true }, ...a], env, state, depth)
      return
  }
}

// ------------------------------------------------------------------------------- harness launches (#240)

/**
 * Claude Code flags that set a session's config: each can switch off this guard (`--bare`, `--safe-mode`,
 * `--setting-sources`, `--settings '{"disableAllHooks":true}'`) or widen what the session loads or may do. The
 * fleet launcher (`loadout exec`) sets the config flags itself; an agent never passes them.
 */
const CLAUDE_CONFIG_FLAGS = new Set([
  '--settings', '--setting-sources', '--bare', '--safe-mode', '--mcp-config', '--strict-mcp-config', '--plugin-dir',
  '--chrome', '--dangerously-skip-permissions', '--allow-dangerously-skip-permissions', '--allowedTools', '--allowed-tools',
])
/** Codex flags that override its config (`-c key=value`, a profile, feature switches) or drop its sandbox. */
const CODEX_CONFIG_FLAGS = new Set(['-c', '--config', '-p', '--profile', '--enable', '--disable', '--dangerously-bypass-approvals-and-sandbox', '--yolo'])
/** Pointing a harness at another config folder starts it without this guard's hooks. */
const HARNESS_HOME_ENV = ['CLAUDE_CONFIG_DIR', 'CODEX_HOME']

/**
 * With a config folder variable set, a direct `claude plugin|plugins …`, `claude mcp list|get …` or
 * `codex plugin …` starts no session (#345): it goes on to the plugin CLI rule (checkHarnessCli), which keeps its
 * own denies. Everything else stays a launch-config deny: a variable value the guard can't read, any word it can't
 * read, a subcommand that is not the very first argument (`claude --debug plugin …`), and any other subcommand
 * (`config`, `mcp add`, `agents`, a session). Through a launcher (`loadout exec`, `herdr agent start`) it is a launch.
 * @param {'claude' | 'codex'} kind @param {Arg[]} a @param {Map<string, string | null>} env @param {string} name
 */
function homeEnvNoSession(kind, a, env, name, via) {
  if (via !== 'direct' || env.get(name) == null || !a.length || a.some((x) => !x.known)) return false
  const sub = a[0].text
  if (kind === 'codex') return sub === 'plugin'
  if (sub === 'plugin' || sub === 'plugins') return true
  return sub === 'mcp' && /^(?:list|get)$/.test(a[1]?.text ?? '')
}

const launchDeny = (kind, what) =>
  deny(
    'launch-config',
    `${kind} ${what}: an agent never starts a session with its own config (it can switch off this guard or widen the session). ` +
      `Start agents with \`loadout exec <loadout> -- ${kind} …\` and no config flags; a different loadout is the coordinator's call`,
  )

/** The fleet launcher's options that take a value (`loadout.mjs` parseArgs). */
const LOADOUT_VALUE_FLAGS = ['--loadout', '-l', '--role', '--add', '--trim', '--cwd', '--name', '--coordinator', '--model', '--format', '--shell', '--rc']

/** `loadout <cmd> [name] [opts] [-- rest]` → its subcommand, loadout name (Arg or null), the options seen and `rest`. */
function parseLoadoutArgs(a) {
  const out = { cmd: null, name: null, flags: new Set(), rest: [] }
  for (let i = 0; i < a.length; i++) {
    const t = a[i].text
    if (t === '--') {
      out.rest = a.slice(i + 1)
      break
    }
    const flag = t.startsWith('--') ? t.split('=')[0] : t
    if (LOADOUT_VALUE_FLAGS.includes(flag)) {
      const v = t.includes('=') ? { text: t.slice(t.indexOf('=') + 1), known: a[i].known } : a[++i]
      out.flags.add(flag)
      if ((flag === '--loadout' || flag === '-l') && v) out.name = v
    } else if (t.startsWith('-')) out.flags.add(flag)
    else if (out.cmd === null) out.cmd = a[i]
    else if (out.name === null) out.name = a[i]
  }
  return out
}

/** A `$(…)` argument that is the fleet launcher's own compiled flags (`$(loadout compile <l> … --format shell)`): its args, else null. */
function loadoutCompileArgs(text) {
  const m = /^\$\((.*)\)$/s.exec(text.trim()) ?? /^`(.*)`$/s.exec(text.trim())
  if (!m || /[;&|<>`$'"\\]/.test(m[1])) return null
  const words = m[1].trim().split(/\s+/)
  if (basename(words[0] ?? '') !== 'loadout' || words[1] !== 'compile') return null
  return words.slice(1).map((w) => ({ text: w, known: true }))
}

/** The calling session's own environment (the hook's, which an agent's command cannot change). */
const hookEnv = (state) => state.ctx.hookEnv ?? process.env

/**
 * The `spawn` rule (#240): a session started on a loadout (`FLEET_LOADOUT`) may start only the loadouts in its
 * `FLEET_SPAWN` list (`*`: any). Each `+` part must be listed; widening it (`--add`, `--cwd` onto another repo's
 * config) or leaving the name to the layers needs `*`. Sessions the person started by hand (no `FLEET_LOADOUT`)
 * are not limited. A loadout session with no `FLEET_SPAWN` at all (a launcher older than #240) fails closed (#260).
 * @param {{ name: Arg | null, flags: Set<string> }} parsed @param {string} via what the agent ran
 */
function checkSpawn(parsed, via, state) {
  const env = hookEnv(state)
  if (!env.FLEET_LOADOUT) return
  // FLEET_SPAWN missing (not empty): its launcher predates the spawn list, so nothing says what it may start
  if (env.FLEET_SPAWN === undefined) deny('loadout-spawn', `${via}: this session (loadout ${env.FLEET_LOADOUT}) has no spawn list (FLEET_SPAWN), so it may start no agent. Restart this session through \`loadout exec\``)
  const list = String(env.FLEET_SPAWN).split(',').map((x) => x.trim()).filter(Boolean)
  if (list.includes('*')) return
  const mine = `this session's loadout (${env.FLEET_LOADOUT}) may start ${list.length ? list.join(', ') : 'no other loadout'}`
  const why = (what) => deny('loadout-spawn', `${via} ${what}: ${mine}. Ask the coordinator to start it`)
  if (!parsed.name) why('without naming a loadout')
  if (!parsed.name.known) why(`with the loadout from ${parsed.name.text}`)
  for (const part of parsed.name.text.split('+')) if (!part || !list.includes(part)) why(`on ${parsed.name.text}`)
  for (const f of ['--add', '--cwd']) if (parsed.flags.has(f)) why(`with ${f}`)
}

/**
 * A harness launch with no loadout, from a session that has one (`FLEET_LOADOUT`): it starts on today's full defaults,
 * wider than any loadout. Commands that start no session (`claude mcp list`, `claude plugin …`, `-v`) are fine.
 */
const CLAUDE_NO_SESSION = new Set(['mcp', 'plugin', 'plugins', 'config', 'doctor', 'update', 'upgrade', 'install', 'auth', 'setup-token', 'migrate-installer', 'agents'])
const CODEX_NO_SESSION = new Set(['mcp', 'plugin', 'doctor', 'update', 'login', 'logout', 'completion', 'apply', 'a', 'features', 'sandbox', 'debug', 'help'])
/** Antigravity (`agy`) and any other harness: only the CLIs the guard already reads (#274); anything else may start a session. */
const OTHER_NO_SESSION = new Set(['mcp', 'plugin', 'plugins', 'help'])
const NO_SESSION = { claude: CLAUDE_NO_SESSION, codex: CODEX_NO_SESSION }
function checkBareLaunch(kind, a, via, state) {
  if (!hookEnv(state).FLEET_LOADOUT) return
  if (a.some((x) => /^(?:-v|-V|--version|-h|--help)$/.test(x.text))) return
  const first = a[0]
  if (first?.known && (NO_SESSION[kind] ?? OTHER_NO_SESSION).has(first.text)) return
  // the fleet launcher's own flags (`claude -l <loadout>`, `--role <r>`, #396): a loadout launch, judged by the spawn list
  if (kind === 'claude') {
    const lo = optionValue(a, ['-l', '--loadout'])
    const role = optionValue(a, ['--role'])
    if (lo || role) {
      const flags = new Set(a.map((x) => x.text.split('=')[0]).filter((t) => t === '--add' || t === '--cwd'))
      return checkSpawn({ name: lo, flags }, via, state)
    }
  }
  deny('loadout-spawn', `${via} starts a new ${kind} session without a loadout (today's full defaults) from a session on loadout ${hookEnv(state).FLEET_LOADOUT}. Start agents with \`loadout exec <loadout> -- ${kind} …\` (a loadout this session may start), or ask the coordinator`)
}

/**
 * An agent-issued `claude` / `codex` launch (directly, after `loadout exec … --`, or in `herdr agent start`): refused
 * when it carries config flags, flags from a substitution the guard can't read, or a different config folder; started
 * without the launcher (`via: 'direct'`), also when the calling session has a loadout (checkBareLaunch).
 * @param {'claude' | 'codex'} kind @param {Arg[]} a the harness's arguments @param {'direct' | 'loadout' | 'herdr'} via
 */
function checkHarnessLaunch(kind, a, env, state, via = 'direct') {
  for (const name of HARNESS_HOME_ENV) if (env.has(name) && !homeEnvNoSession(kind, a, env, name, via)) launchDeny(kind, `with ${name} set`)
  checkHarnessCli(kind, a, state)
  if (kind === 'claude') {
    const sub = a.find((x) => !x.text.startsWith('-'))
    if (sub?.known && sub.text === 'config' && /^(?:set|add|remove)$/.test(a[a.indexOf(sub) + 1]?.text ?? '')) settingsWriteDeny(`claude config ${a[a.indexOf(sub) + 1].text}`)
  }
  let compiled = null
  for (let i = 0; i < a.length; i++) {
    const { text, known } = a[i]
    if (text === '--') break
    if (!known) {
      if (/^["']?(?:\$\(|`)/.test(text)) {
        const args = loadoutCompileArgs(text)
        if (!args) launchDeny(kind, `with arguments from ${text.slice(0, 60)}`)
        compiled = args
      }
      continue
    }
    const flag = text.startsWith('--') ? text.split('=')[0] : text
    if (kind === 'claude') {
      if (CLAUDE_CONFIG_FLAGS.has(flag)) launchDeny(kind, flag)
      if (flag === '--permission-mode') {
        const v = text.includes('=') ? { text: text.slice(text.indexOf('=') + 1), known } : a[i + 1]
        if (!v?.known || !/^(?:default|plan)$/.test(v.text)) launchDeny(kind, `--permission-mode ${v?.text ?? ''}`.trim())
      }
    } else {
      if (CODEX_CONFIG_FLAGS.has(flag) || /^-c./.test(text)) launchDeny(kind, flag.length > 12 ? flag.slice(0, 12) : flag)
      if (flag === '-s' || flag === '--sandbox' || /^-s./.test(text)) {
        const v = text.includes('=') ? text.slice(text.indexOf('=') + 1) : /^-s./.test(text) ? text.slice(2) : a[i + 1]?.text
        if (!/^(?:read-only|workspace-write)$/.test(v ?? '')) launchDeny(kind, `--sandbox ${v ?? ''}`.trim())
      }
    }
  }
  if (compiled) checkSpawn(parseLoadoutArgs(compiled), '`$(loadout compile …)`', state)
  else if (via !== 'loadout') checkBareLaunch(kind, a, via === 'herdr' ? '`herdr agent start`' : `\`${kind}\``, state)
}

// ------------------------------------------------------------------------------- plugin and MCP CLIs (#259)

/** This guard's own plugin name (its manifest): removing it switches the guard off for every later session. */
const GUARD_PLUGIN = (() => {
  try {
    return JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'plugin.json'), 'utf8')).name || 'guard'
  } catch {
    return 'guard'
  }
})()

/**
 * The read-only subcommands of each harness's plugin and MCP CLIs. Everything else there changes what every later
 * session loads (an MCP server, a plugin, a marketplace, a plugin's saved options) and is denied, but for the
 * install / update / uninstall verbs on a plugin from an allowed marketplace (`guard.pluginMarketplaces`).
 */
const CLI_READS = {
  claude: { mcp: ['list', 'get', 'serve', 'help'], plugin: ['list', 'details', 'help', 'validate', 'eval', 'tag', 'test', 'configure'], marketplace: ['list', 'help'] },
  codex: { mcp: ['list', 'get', 'help'], plugin: ['list', 'help'], marketplace: ['list', 'help'] },
  agy: { mcp: ['list', 'help'], plugin: ['list', 'validate', 'help'], marketplace: [] },
}
/** Plugin verbs agents may run on an allowed marketplace's plugins, per harness, and their marketplace refresh verb. */
const PLUGIN_VERBS = {
  claude: { install: ['install', 'i', 'uninstall', 'remove', 'update'], refresh: 'update' },
  codex: { install: ['add', 'remove'], refresh: 'upgrade' },
  agy: { install: ['install'], refresh: null },
}
/** Flags those verbs may carry (value flags take the next word). Anything else is denied: fail closed. */
const PLUGIN_FLAGS = {
  claude: { bare: ['--json', '--keep-data', '-h', '--help'], value: ['-s', '--scope'] },
  codex: { bare: ['--json', '-h', '--help'], value: ['-m', '--marketplace'] },
  agy: { bare: ['-h', '--help'], value: [] },
}
const GATED_FIRST = /^(?:mcp|plugins?)$/
const CHANGE_VERBS = /^(?:add|add-json|add-from-claude-desktop|remove|rm|install|i|uninstall|update|upgrade|enable|disable|init|new|prune|autoremove|restore-set-aside|import|link|login|logout|reset-project-choices)$/

const harnessCliDeny = (kind, what, list) =>
  deny(
    'harness-config',
    `${kind} ${what}: it changes what every later session loads (MCP servers, plugins, marketplaces); agents add, remove, enable and disable none of these. ` +
      (list.length
        ? `Agents may only install, update or uninstall plugins from ${list.join(', ')} (as plugin@marketplace, local or user scope) and refresh those marketplaces; anything else is the person's to run`
        : 'No plugin marketplace is open to agents (guard.pluginMarketplaces); the person runs it'),
  )

const guardRemovedDeny = (what) =>
  deny('harness-config', `${what} removes the ${GUARD_PLUGIN} plugin, which switches this guard off for every later session; an agent may only reinstall it in the same command (uninstall, then install). The person removes it`)

/** The value of one of `names` in `a` (`--x v`, `--x=v`, `-xv` for a one-letter flag), else null. */
const optionValue = (a, names) => {
  for (let i = 0; i < a.length; i++) {
    const t = a[i].text
    for (const n of names) {
      if (t === n) return a[i + 1] ?? { text: '', known: true }
      if (t.startsWith(`${n}=`)) return { text: t.slice(n.length + 1), known: a[i].known }
    }
  }
  return null
}

/**
 * `claude mcp …` / `claude plugin …`, `codex mcp …` / `codex plugin …`, `agy mcp …` / `agy plugin …` (#259): each
 * change to MCP servers, plugins or marketplaces outlives this session, so an agent could widen every later one. Reads
 * pass; installing, updating and uninstalling a plugin pass only for a marketplace in `guard.pluginMarketplaces` at
 * local or user scope (the release flow reinstalls plugins that way); everything else is denied.
 * @param {'claude' | 'codex' | 'agy'} kind @param {Arg[]} a the harness's arguments
 */
function checkHarnessCli(kind, a, state) {
  const allowed = state.ctx.pluginMarketplaces ?? []
  const no = (what) => harnessCliDeny(kind, what, allowed)
  const reads = CLI_READS[kind]
  // the first word that is not a flag; a flag's value may come first (`claude --model x plugin …`), so look one further
  let at = a.findIndex((x) => !x.text.startsWith('-'))
  if (at === -1) return
  if (a[at].known && !GATED_FIRST.test(a[at].text) && at > 0 && a[at - 1].text.startsWith('-') && !a[at - 1].text.includes('=')) {
    const next = a.findIndex((x, i) => i > at && !x.text.startsWith('-'))
    if (next !== -1 && a[next].known && GATED_FIRST.test(a[next].text)) at = next
  }
  const first = a[at]
  if (!first.known) {
    // `claude $SUB install x`: the subcommand is hidden, the verb is not
    if (a.slice(at + 1).some((x) => x.known && CHANGE_VERBS.test(x.text))) no(`with its subcommand from ${first.text}`)
    return
  }
  if (!GATED_FIRST.test(first.text)) return
  const group = first.text === 'mcp' ? 'mcp' : 'plugin'
  if (a.some((x) => x.known && /^(?:-h|--help)$/.test(x.text))) return
  const rest = a.slice(at + 1)
  const pos = rest.filter((x) => !x.text.startsWith('-'))
  const verb = pos[0]
  if (!verb) return
  if (!verb.known) no(`${first.text} with its verb from ${verb.text}`)
  if (group === 'mcp') {
    if (!reads.mcp.includes(verb.text)) no(`mcp ${verb.text}`)
    return
  }
  if (verb.text === 'marketplace') {
    const mverb = pos[1]
    if (!mverb) return
    if (!mverb.known) no(`plugin marketplace with its verb from ${mverb.text}`)
    if (reads.marketplace.includes(mverb.text)) return
    if (mverb.text !== PLUGIN_VERBS[kind].refresh) no(`plugin marketplace ${mverb.text}`)
    const name = pos[2]
    if (!name) no(`plugin marketplace ${mverb.text} with no name (every marketplace)`)
    if (!name.known || !allowed.includes(name.text) || pos.length > 3) no(`plugin marketplace ${mverb.text} ${name.text}`)
    return
  }
  if (reads.plugin.includes(verb.text)) {
    // `claude plugin configure <p> --values-stdin` saves a plugin's options; showing them is a read
    if (kind === 'claude' && verb.text === 'configure' && rest.some((x) => x.text.startsWith('--values'))) no('plugin configure --values-stdin')
    return
  }
  if (!PLUGIN_VERBS[kind].install.includes(verb.text)) no(`plugin ${verb.text}`)
  // the verb's own words: one plugin, and only the flags it needs
  const words = rest.slice(rest.indexOf(verb) + 1)
  const flags = PLUGIN_FLAGS[kind]
  const targets = []
  for (let i = 0; i < words.length; i++) {
    const t = words[i].text
    if (!words[i].known) no(`plugin ${verb.text} with ${t}`)
    if (!t.startsWith('-')) {
      targets.push(t)
      continue
    }
    const flag = t.split('=')[0]
    if (flags.value.includes(flag)) {
      if (!t.includes('=')) i++
      continue
    }
    if (!flags.bare.includes(t)) no(`plugin ${verb.text} ${flag}`)
  }
  const what = `plugin ${verb.text} ${targets.join(' ')}`.trim()
  if (targets.length !== 1) no(`${what} (name exactly one plugin, as plugin@marketplace)`)
  const scope = optionValue(words, ['-s', '--scope'])
  if (scope && !/^(?:local|user)$/.test(scope.text)) no(`${what} --scope ${scope.text}`)
  const [plugin, market, extra] = targets[0].split('@')
  const viaFlag = kind === 'codex' ? optionValue(words, ['-m', '--marketplace'])?.text : undefined
  const marketplace = market ?? viaFlag
  if (!plugin || extra !== undefined || !marketplace || (market && viaFlag && market !== viaFlag)) no(`${what} (name the plugin as plugin@marketplace)`)
  if (!allowed.includes(marketplace)) no(`${what} (marketplace ${marketplace})`)
  // removing this guard is allowed only when the same command puts it back
  if (plugin === GUARD_PLUGIN) {
    if (/^(?:uninstall|remove)$/.test(verb.text)) state.guardRemoved = `${kind} ${what}`
    else if (/^(?:install|i|add)$/.test(verb.text)) state.guardRemoved = null
  }
}

/** `loadout exec [l] [opts] -- <harness> …`: the spawn rule, then the harness's own arguments get the same check. */
function checkLoadout(a, env, state) {
  const parsed = parseLoadoutArgs(a)
  if (parsed.cmd?.text !== 'exec') return
  checkSpawn(parsed, '`loadout exec`', state)
  const harness = parsed.rest[0]?.known ? basename(parsed.rest[0].text) : null
  if (harness === 'codex') return checkHarnessLaunch('codex', parsed.rest.slice(1), env, state, 'loadout')
  // claude, and anything the launcher may treat as one: its arguments must not carry config either
  checkHarnessLaunch('claude', parsed.rest.slice(1), env, state, 'loadout')
}

/** `herdr-wt <name> [--kind k] [--loadout l] [--no-agent] [-- agent args]` (not `rm`): starts an agent in a new tree. */
function checkHerdrWt(a, env, state) {
  if (a[0]?.text === 'rm' || a.some((x) => x.text === '--no-agent' || x.text === '-h' || x.text === '--help')) return
  const i = a.findIndex((x) => x.text === '--')
  const own = i === -1 ? a : a.slice(0, i)
  const rest = i === -1 ? [] : a.slice(i + 1)
  const kindArg = flagValue(own, ['--kind'])
  const kind = !kindArg ? 'claude' : kindArg.known && (kindArg.text === 'claude' || kindArg.text === 'codex') ? kindArg.text : null
  const loadout = flagValue(own, ['--loadout'])
  if (kind && rest.length) checkHarnessLaunch(kind, rest, env, state, 'loadout')
  // a bound tree starts a claude agent on its loadout; anything else starts on the full defaults
  if (loadout && kind === 'claude') return checkSpawn({ name: loadout, flags: new Set() }, '`herdr-wt --loadout`', state)
  // codex, agy or a kind the guard can't read: the loadout must still be one this session may start (#274)
  if (loadout) checkSpawn({ name: loadout, flags: new Set() }, '`herdr-wt --loadout`', state)
  if (!loadout && hookEnv(state).FLEET_LOADOUT) deny('loadout-spawn', `\`herdr-wt\` without --loadout starts an agent on today's full defaults from a session on loadout ${hookEnv(state).FLEET_LOADOUT}. Add \`--loadout <l>\` (one this session may start), or \`--no-agent\``)
}

/** `herdr pane run <pane> <command…>` runs shell text; `herdr agent start … -- <args>` starts a harness. */
function checkHerdr(a, env, state, depth) {
  const pos = a.filter((x) => !x.text.startsWith('-'))
  if (pos[0]?.text === 'pane' && pos[1]?.text === 'run') {
    const at = a.indexOf(pos[1])
    return walkArgs(a.slice(at + 2), state, depth)
  }
  if (pos[0]?.text === 'agent' && pos[1]?.text === 'start') {
    const kind = flagValue(a, ['--kind'])
    const i = a.findIndex((x) => x.text === '--')
    const rest = i === -1 ? [] : a.slice(i + 1)
    if (kind?.known && kind.text === 'codex') return checkHarnessLaunch('codex', rest, env, state, 'herdr')
    if (!kind?.known || kind.text === 'claude') return checkHarnessLaunch('claude', rest, env, state, 'herdr')
    // agy, gemini, …: no loadout reaches them through herdr, so from a loadout session it is a bare launch (#274)
    return checkBareLaunch(kind.text, rest, '`herdr agent start`', state)
  }
}

/**
 * The clipboard may hold a token the human just copied from a dashboard: no agent reads it. The one
 * way to use it is the secret helper's `set NAME --from-clipboard`, which pipes it into Doppler in-process and
 * prints only SET, the length and a fingerprint.
 */
const clipboardDeny = (what) =>
  deny('clipboard-read', `${what} reads the clipboard, which may hold a token the human just copied. Store it with \`${SECRET} set NAME --project P --config C --from-clipboard\` (value never printed)`)
/**
 * Inline code that reads the clipboard: AppleScript `the clipboard` (`set the clipboard to …` writes
 * it) and JXA pasteboards, or a clipboard API in python/node. `pbpaste` inside a process call is
 * caught when the call's strings are walked as commands; a doc string that only mentions it is data.
 */
const OSA_READS_CLIPBOARD = /\bthe\s+clipboard\b|\bclipboard\s+info\b|NSPasteboard|\bpasteboard\b/i
const CODE_READS_CLIPBOARD = /NSPasteboard|pyperclip\.paste\s*\(|\bclipboardy\b[^\n]*\bread|clipboard_get\s*\(|grabclipboard\s*\(/

/** Index of the first argument that is not a flag (or a listed flag's value). */
function skipFlags(a, withValue) {
  let i = 0
  while (i < a.length) {
    const t = a[i].text
    if (t === '--') return i + 1
    if (!t.startsWith('-') || t === '-') return i
    if (withValue.includes(t)) i += 2
    else i += 1
  }
  return i
}

/** Value of the first of `names` (`--x v`, `--x=v`, `-xv` for one-letter flags). */
function flagValue(a, names) {
  for (let i = 0; i < a.length; i++) {
    const t = a[i].text
    for (const n of names) {
      if (t === n) return a[i + 1] ?? null
      if (t.startsWith(`${n}=`)) return { text: t.slice(n.length + 1), known: a[i].known }
      if (/^-[a-zA-Z]$/.test(n) && t.startsWith(n) && t.length > 2 && !t.startsWith('--')) return { text: t.slice(2), known: a[i].known }
    }
  }
  return null
}

function walkText(arg, state, depth) {
  if (!arg.known) {
    if (sensitive(state)) deny('hidden-script', 'the command runs a script string the guard cannot read')
    return
  }
  walk(arg.text, state, depth + 1)
}

function walkArgs(args, state, depth) {
  if (args.length === 0) return
  if (args.some((x) => !x.known) && sensitive(state)) deny('hidden-script', 'the command evaluates a string the guard cannot read')
  walk(args.map((x) => x.text).join(' '), state, depth + 1)
}

function execAfterDashDash(a, env, state, depth, stdin) {
  const i = a.findIndex((x) => x.text === '--')
  if (i === -1) return
  return exec(a.slice(i + 1), env, state, depth, stdin)
}

/**
 * The words `read` may set as variables. Every known word that is not an option counts, option values too (fail
 * closed: zsh's `-k [n]` takes an optional value). An unreadable word counts unless it is the value of an option
 * that takes one (`read -p "$msg" answer`): -a -d -i -k -n -N -p -t -u, ending a cluster.
 * @param {Arg[]} a
 */
function readNames(a) {
  const out = []
  for (let i = 0; i < a.length; i++) {
    const t = a[i].text
    if (a[i].known && t.startsWith('-') && t.length > 1) {
      if (/^-[a-zA-Z]*[adiknNptu]$/.test(t) && !a[i + 1]?.known) i++
      continue
    }
    out.push(a[i])
  }
  return out
}

function execEnv(a, env, state, depth, stdin) {
  const local = new Map(env)
  let i = 0
  while (i < a.length) {
    const t = a[i].text
    if (t === '--') {
      i++
      break
    }
    if (t === '-S' || t === '--split-string') {
      const words = splitWords(a[i + 1]?.text ?? '').map((w) => resolveWord(w, state, depth))
      return exec([...words, ...a.slice(i + 2)], local, state, depth, stdin)
    }
    if (t.startsWith('--split-string=') || (t.startsWith('-S') && t.length > 2)) {
      const body = t.startsWith('-S') ? t.slice(2) : t.slice('--split-string='.length)
      const words = splitWords(body).map((w) => resolveWord(w, state, depth))
      return exec([...words, ...a.slice(i + 1)], local, state, depth, stdin)
    }
    if (['-u', '--unset', '-C', '--chdir', '-P'].includes(t)) {
      i += 2
      continue
    }
    if (t.startsWith('-')) {
      i++
      continue
    }
    // `env "FLEET_$(x)=1" …` / `env $(cat vars) …`: an assignment whose name the guard can't read (#353)
    if (unreadableLoadoutName(a[i], { assignmentOnly: true })) loadoutEnvDeny()
    const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s.exec(t)
    if (m) {
      local.set(m[1], a[i].known ? m[2] : null)
      i++
      continue
    }
    break
  }
  if (i >= a.length) return checkEnv(local, state)
  return exec(a.slice(i), local, state, depth, stdin)
}

const PM_BUILTINS = new Set([
  'install', 'i', 'add', 'remove', 'rm', 'uninstall', 'update', 'up', 'upgrade', 'run', 'run-script', 'test', 't', 'start',
  'publish', 'link', 'unlink', 'outdated', 'why', 'list', 'ls', 'store', 'config', 'init', 'audit', 'import', 'rebuild',
  'prune', 'fetch', 'patch', 'patch-commit', 'env', 'setup', 'licenses', 'root', 'bin', 'info', 'view', 'pack', 'create',
  'workspaces', 'workspace', 'set', 'cache', 'dedupe', 'help', 'approve-builds', 'self-update', 'recursive', 'install-test',
])

function execPackageManager(name, a, env, state, depth, stdin) {
  const i = skipFlags(a, ['-C', '--dir', '--filter', '-F', '--workspace', '-w', '--cwd', '--reporter', '--loglevel'])
  const sub = a[i]
  if (!sub) return
  if (!sub.known) {
    if (sensitive(state)) deny('hidden-program', 'the package-manager command comes from a variable')
    return
  }
  const rest = a.slice(i + 1)
  if (sub.text === 'exec' || sub.text === 'dlx' || sub.text === 'x') {
    const c = flagValue(rest, ['-c', '--shell-mode'])
    if (c && c.text !== '') return walkText(c, state, depth)
    return exec(rest.slice(skipFlags(rest, ['-p', '--package'])), env, state, depth, stdin)
  }
  if (name === 'yarn' && sub.text === 'workspace') return exec([{ text: 'yarn', known: true }, ...rest.slice(1)], env, state, depth, stdin)
  if (PM_BUILTINS.has(sub.text)) return
  // `pnpm wrangler …`, `pnpm nx …`: runs the package bin (or a script) of that name.
  return exec(a.slice(i), env, state, depth, stdin)
}

function execShell(a, state, depth, stdin) {
  for (let i = 0; i < a.length; i++) {
    const t = a[i].text
    if (t === '--') break
    if (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(t) || t === '-c') return walkText(a[i + 1] ?? { text: '', known: true }, state, depth)
    if (t === '-o' || t === '+o' || t === '-O' || t === '+O') {
      i++
      continue
    }
    if (t.startsWith('-') || t.startsWith('+')) continue
    return // a script file: not readable here
  }
  if (stdin?.text !== undefined) return walk(stdin.text, state, depth + 1)
  if (stdin?.opaque && (stdin.decoded || (!stdin.download && sensitive(state)))) {
    deny('decoded-to-shell', 'the command pipes generated or decoded text into a shell, so the guard cannot see what runs')
  }
}

/** The board CLI's subcommand (`reply-setup`), or `reply-setup` when it can't be read. */
function boardSubcommand(a) {
  const sub = a.find((x) => !x.text.startsWith('-'))
  return sub && !sub.known ? 'reply-setup' : sub?.text
}

function execInterpreter(name, a, state, depth, stdin) {
  if (name === 'node' || name === 'nodejs') {
    // our own output filter: `node …/run-filtered.mjs '<command>'`
    if (a[0]?.known && basename(a[0].text) === 'run-filtered.mjs') return walkText(a[1] ?? { text: '', known: true }, state, depth)
    // the usage footer's installer rewrites Claude settings and Herdr config: the human runs apply/remove (#135)
    const script = a.find((x) => !x.text.startsWith('-'))
    // board reply-setup makes the key that signs the person's pane answers (#186)
    if (script && /(?:^|\/)board(?:\.mjs)?$/.test(script.text) && boardSubcommand(a.slice(a.indexOf(script) + 1)) === 'reply-setup') boardReplyDeny('board reply-setup')
    if (script && /(?:^|\/)usage\/setup\.mjs$/.test(script.text)) {
      const sub = a[a.indexOf(script) + 1]
      if (!sub?.known || /^(?:apply|remove)$/.test(sub.text)) settingsWriteDeny(`${script.text} ${sub?.text ?? ''}`.trim())
    }
  }
  const flags = {
    node: ['-e', '--eval', '-p', '--print'],
    nodejs: ['-e', '--eval', '-p', '--print'],
    python: ['-c'],
    python3: ['-c'],
    perl: ['-e', '-E'],
    ruby: ['-e'],
    osascript: ['-e'],
    php: ['-r'],
    deno: [],
  }[name] ?? []
  let code = null
  if (name === 'deno' && a[0]?.text === 'eval') code = a[1] ?? null
  else if (name === 'osascript' && a.some((x) => x.text === '-e')) {
    // every `-e` line is one line of the same script
    const lines = a.flatMap((x, i) => (x.text === '-e' && a[i + 1] ? [a[i + 1]] : []))
    code = { text: lines.map((x) => x.text).join('\n'), known: lines.every((x) => x.known) }
  }
  else {
    for (let i = 0; i < a.length && code === null; i++) {
      const t = a[i].text
      for (const f of flags) {
        if (t === f) code = a[i + 1] ?? null
        else if (f.startsWith('--') && t.startsWith(`${f}=`)) code = { text: t.slice(f.length + 1), known: a[i].known }
        else if (!f.startsWith('--') && /^-[a-zA-Z]+$/.test(t) && t.endsWith(f.slice(1)) && name !== 'node') code = a[i + 1] ?? null
      }
    }
  }
  // The script comes from stdin when there is no script operand, or the first operand is `-`
  // (`python3 - arg1 <<'EOF'`); the words after `-` are its argv.
  const firstOperand = a.find((x) => !x.text.startsWith('-') || x.text === '-')
  if (code === null && (!firstOperand || firstOperand.text === '-') && stdin?.text !== undefined) {
    code = { text: stdin.text, known: true }
  }
  if (code === null) return
  if (!code.known) {
    if (sensitive(state)) deny('hidden-script', 'inline code the guard cannot read')
    return
  }
  inspectCode(code.text, state, depth, name)
}

// ------------------------------------------------------------------------------- inline code

const OCTOKIT = /\b(?:pulls\.dismissReview|repos\.(?:merge|update|delete|updateBranchProtection|deleteBranchProtection|createOrUpdateEnvironment|deleteAnEnvironment|createRepoRuleset|updateRepoRuleset|deleteRepoRuleset)|actions\.(?:createOrUpdateRepoSecret|createOrUpdateEnvironmentSecret|deleteRepoSecret|createRepoVariable|updateRepoVariable|deleteRepoVariable))\s*\(/
/** Octokit calls that merge or review a PR: asked, like `gh pr merge` / `gh pr review --approve`. */
const OCTOKIT_ASK = /\bpulls\.(merge|createReview|submitReview)\s*\(/
/** GraphQL mutations the human may approve in a prompt: merge, auto-merge, merge queue, reviews. */
const GQL_ASK_NAMES = new Set(['mergePullRequest', 'enablePullRequestAutoMerge', 'enqueuePullRequest', 'addPullRequestReview', 'submitPullRequestReview'])
const GQL_ASK = new RegExp(String.raw`\b(?:${[...GQL_ASK_NAMES].join('|')})\b`)
const GQL_REVIEW = new Set(['addPullRequestReview', 'submitPullRequestReview'])
const GQL_MUTATIONS = /\b(?:dismissPullRequestReview|mergeBranch|(?:create|update|delete)RepositoryRuleset|(?:create|update|delete)BranchProtectionRule|updateRepository|deleteRepository|archiveRepository|updateEnvironment|deleteEnvironment|approveDeployments|rejectDeployments|rerequestCheckSuite|(?:create|update)CheckRun|createCheckSuite|dequeuePullRequest|updateRefs?|createRef|deleteRef|createCommitOnBranch|transferRepository|createDeployment(?:Status)?|updateRepositoryWebCommitSignoffSetting|updatePullRequestBranch)\b/

/**
 * GraphQL mutations an agent may send (PR/issue housekeeping). Every other mutation is refused, so a
 * new or overlooked one (approveDeployments, enqueuePullRequest, updateRef by node id, …) fails closed.
 */
const GQL_ALLOWED = new Set([
  'createPullRequest', 'updatePullRequest', 'closePullRequest', 'reopenPullRequest', 'markPullRequestReadyForReview',
  'convertPullRequestToDraft', 'requestReviews', 'addComment', 'updateIssueComment', 'deleteIssueComment',
  'addPullRequestReviewThreadReply', 'resolveReviewThread', 'unresolveReviewThread', 'minimizeComment', 'unminimizeComment',
  'addLabelsToLabelable', 'removeLabelsFromLabelable', 'addAssigneesToAssignable', 'removeAssigneesFromAssignable',
  'addReaction', 'removeReaction', 'createIssue', 'updateIssue', 'closeIssue', 'reopenIssue', 'pinIssue', 'unpinIssue',
  'addProjectV2ItemById', 'updateProjectV2ItemFieldValue', 'deleteProjectV2Item', 'linkRepositoryToProject',
])

/**
 * What a GraphQL document does: `{ deny: reason }` (refs, settings, or a mutation off the allow-list),
 * `{ ask: names }` (merge, auto-merge, merge queue, or a review that may approve), or null.
 * A review whose event is visibly COMMENT or REQUEST_CHANGES (and no APPROVE anywhere) is not asked.
 * @param {string} text query text (or a JSON body)
 */
export function graphqlVerdict(text) {
  const t = String(text).replace(/\\n/g, '\n').replace(/\\"/g, '"')
  if (GQL_MUTATIONS.test(t)) return { deny: 'a GitHub GraphQL mutation that writes refs or changes repo settings' }
  const named = [...new Set([...t.matchAll(new RegExp(GQL_ASK.source, 'g'))].map((x) => x[0]))]
  const nonApproving = /\bevent\b\W{0,4}(?:COMMENT|REQUEST_CHANGES)\b/.test(t) && !/\bAPPROVE\b/.test(t)
  const asks = named.filter((n) => !(GQL_REVIEW.has(n) && nonApproving))
  const verdict = asks.length > 0 ? { ask: asks } : null
  const m = /\bmutation\b[^{]*\{/.exec(t)
  if (!m) return verdict
  // top-level fields of the mutation: `name(` or `alias: name(` right inside the first brace level
  const body = t.slice(m.index + m[0].length)
  const names = []
  let level = 1
  for (let i = 0; i < body.length && level > 0; i++) {
    const c = body[i]
    if (c === '{') level++
    else if (c === '}') level--
    else if (c === '(') {
      // skip the argument list
      let d = 1
      for (i++; i < body.length && d > 0; i++) d += body[i] === '(' ? 1 : body[i] === ')' ? -1 : 0
      i--
    } else if (level === 1 && /[A-Za-z_]/.test(c) && !/[\w$]/.test(body[i - 1] ?? '')) {
      const w = /^[A-Za-z_]\w*/.exec(body.slice(i))[0]
      const after = body.slice(i + w.length).trimStart()
      if (!after.startsWith(':')) names.push(w)
      i += w.length - 1
    }
  }
  const bad = names.filter((n) => !GQL_ALLOWED.has(n) && !GQL_ASK_NAMES.has(n))
  if (names.length === 0 || bad.length > 0) {
    return { deny: `the GraphQL mutation ${bad.join(', ') || '(unreadable)'} is not on the agent allow-list (PR/issue housekeeping; merges and reviews ask first)` }
  }
  return verdict
}

/** Deny or ask for a GraphQL document (see graphqlVerdict). PR merges by node id: the hook can't name the PR. */
function graphqlCheck(text, via, denyId, state) {
  const v = graphqlVerdict(text)
  if (v?.deny) deny(denyId, `${via}: ${v.deny}`)
  if (v?.ask) {
    const merges = v.ask.filter((n) => !GQL_REVIEW.has(n))
    ask(state, {
      id: 'graphql-pr-write',
      kind: 'graphql',
      mutations: v.ask,
      why: `${via} runs ${v.ask.join(', ')}, which ${merges.length > 0 ? 'merges (or queues/auto-merges) a PR' : 'may approve a PR'} by node id (the guard can't tell which PR)`,
    })
  }
}

/**
 * A git config file (repo, worktree, global, system, and any `<dir>/git/config`, which git reads as
 * the global config when XDG_CONFIG_HOME=<dir>): writing one can set a credential helper or include.
 */
export const GIT_CONFIG_PATH = /(?:^|\/)(?:\.git\/(?:config(?:\.worktree)?|worktrees\/[^/]+\/config(?:\.worktree)?)|\.gitconfig|git\/config|etc\/gitconfig)$/

/**
 * Codex's home (`$CODEX_HOME`, default `~/.codex`) as a path pattern: the loadout profiles `fleet-*.config.toml`
 * that `loadout sync codex` prints live there (#240).
 */
const CODEX_HOME_RE = (() => {
  const dirs = ['\\.codex']
  const env = process.env.CODEX_HOME
  if (env && env.startsWith('/')) dirs.push(escapeRe(env.replace(/\/+$/, '').replace(/^\//, '')))
  return `(?:${dirs.join('|')})`
})()

/**
 * Settings and loadout files (Claude Code project, local and user settings; the fleet repo and user config; the
 * user's loadout files, a tree's loadout binding and the Codex loadout profiles, #240): they register these hooks,
 * set the repo-mode switch or choose what a session loads. The person edits them; agents draft elsewhere.
 */
export const CLAUDE_SETTINGS_PATH = new RegExp(
  String.raw`(?:^|\/)(?:\.claude\/settings(?:\.local)?\.json|fleet\.config\.json|\.config\/fleet\/(?:config\.json|board-reply\.pub|loadouts(?:\/.*)?)|\.fleet\/loadout\.json|secret-guard\/defaults\.json|` +
    CODEX_HOME_RE +
    String.raw`\/fleet-[^/]*\.config\.toml)$`,
)
/** The board pane's pinned reply key (#186): `board watch` trusts answers signed for it, so agents never write it. */
export const BOARD_REPLY_PUB = /(?:^|\/)\.config\/fleet\/board-reply\.pub$/
/** The keyring item that holds the board pane's private reply key. */
const BOARD_REPLY_SERVICE = 'fleet-board-reply'
/** Why the board reply key is the person's alone (the deny reason, after what was tried). */
export const BOARD_REPLY_WHY = "the board pane's reply key signs the person's answers (\"yes\") to agents; only the person runs `board reply-setup`, and agents never read, replace or remove the key"
const boardReplyDeny = (what) =>
  deny('board-reply-key', `${what}: ${BOARD_REPLY_WHY}`)

/** Code that writes, copies, moves or links files. */
const CODE_WRITES = /\b(?:open\s*\([^)]*["'`][wa+x]|write(?:File|FileSync|_text|_bytes)?|append(?:File|FileSync)?|copy(?:file|2|File)?|rename|move|symlink|link|truncate|fs\.\w*[Ww]rite|Path\s*\()/

/**
 * More ways code changes a file, on top of CODE_WRITES (#306): any open (its mode is judged by `readOnlyCode`), deletes,
 * mode/owner/time changes, a write on a handle, any *Write*, fs-extra output/ensure call, and starting a process (a
 * shell under it can redirect into the file).
 */
const CODE_WRITE_FAMILIES = new RegExp(
  [
    String.raw`\bopen(?:Sync)?\s*\(`,
    String.raw`\b(?:unlink|unlinkSync|rm|rmSync|rmdir|rmdirSync|remove|removedirs|rmtree)\s*\(`,
    String.raw`\b(?:chmod|chmodSync|lchmod|lchmodSync|chown|chownSync|lchown|lchownSync|utimes|utimesSync|lutimes|lutimesSync|futimes|futimesSync|utime|touch)\s*\(`,
    String.raw`\bwritev?(?:Sync)?\s*\(`,
    String.raw`\bflags?\s*[:=]\s*['"][^'"]*[wax+]`, // readFileSync(p, { flag: 'w+' }) truncates
    String.raw`\b\w*(?:[Ww]rite|[Oo]utput[A-Z]|[Ee]nsure(?:File|Link|Symlink))\w*\s*\(`,
    String.raw`\b(?:exec|execSync|execFile|execFileSync|spawn|spawnSync|fork|system|popen|Popen|run|call|check_call|check_output|getoutput|getstatusoutput|exec[lv]p?e?|spawn[lv]p?e?|posix_spawnp?)\s*\(`,
    String.raw`\b(?:Bun\.spawn|Bun\.spawnSync|Bun\.\$|Deno\.Command|Deno\.run|subprocess\.\w+)\b`,
  ].join('|'),
)

/** Calls that only read, compute or print (matched on the full dotted name or its last part). */
const READ_CALLS = new Set(
  (
    'require console.log console.error console.info console.warn console.dir console.table process.stdout.write process.stderr.write ' +
    'JSON.parse JSON.stringify Object.keys Object.values Object.entries Object.fromEntries Array.isArray Array.from ' +
    'readFileSync readFile existsSync statSync lstatSync readdirSync realpathSync open openSync ' +
    'map filter find findIndex some every forEach reduce includes indexOf join split slice trim trimEnd trimStart startsWith endsWith ' +
    'toLowerCase toUpperCase toString padEnd padStart at flat flatMap sort reverse concat entries keys values has get String Number Boolean ' +
    'parseInt parseFloat Set Map dirname basename extname relative resolve normalize isAbsolute cwd ' +
    'print len sorted list dict str int float bool sum min max enumerate range zip any all set tuple repr isinstance ' +
    'json.load json.loads json.dumps load loads dumps read read_text read_bytes readline readlines exists is_file is_dir ' +
    'Path expanduser abspath realpath isfile isdir getcwd strip rstrip lstrip splitlines lower upper format items ' +
    'sys.stdout.write sys.stderr.write fnmatch glob iglob rglob'
  ).split(' '),
)
const CALL_KEYWORDS = new Set('if for while switch catch function return typeof await async in of and or not elif with as lambda yield else do new void delete'.split(' '))
const JS_READ_MODULES = new Set(['fs', 'node:fs', 'path', 'node:path', 'os', 'node:os'])
const PY_READ_IMPORTS = new Set(['json', 'sys', 'os', 'os.path', 'pathlib', 're', 'glob', 'fnmatch'])

/**
 * Inline code that provably only reads (#306): every call is on READ_CALLS (stdout/stderr `.write` only when spelled
 * out), `open` has no mode or a literal read mode, `require` loads only fs/path/os or a `.json` file, python imports
 * only file-reading modules. A computed call (`x['w'](`, `f()(`), a tagged template or any other name is not judged
 * read-only, so it falls back to the write patterns (nothing they catch is lost).
 */
export function readOnlyCode(code, lang = '') {
  const py = /^python/.test(lang)
  if (/[\])]\s*\(/.test(code.replace(/\b(?:if|for|while|switch|catch|elif|print|return)\s*\(/g, ''))) return false
  if (!py && /[\w$]\s*`/.test(code)) return false
  for (const m of code.matchAll(/([A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*)*)\s*\(/g)) {
    const full = m[1].replace(/\s+/g, '')
    const last = full.split('.').at(-1)
    if (CALL_KEYWORDS.has(full)) continue
    if (/^(?:process\.std(?:out|err)|sys\.std(?:out|err))\.write$/.test(full)) continue
    if (last === 'write' || last === 'writelines') return false
    if (!READ_CALLS.has(full) && !READ_CALLS.has(last)) return false
    const rest = code.slice(m.index + m[0].length - 1)
    if (last === 'require') {
      const arg = /^\(\s*(['"])([^'"]+)\1\s*\)/.exec(rest)
      if (!arg || !(JS_READ_MODULES.has(arg[2]) || /\.json$/.test(arg[2]))) return false
    }
    if (last === 'open' || last === 'openSync') {
      const args = /^\(([^()]*)\)/.exec(rest)
      if (!args) return false
      const parts = args[1].split(',').map((s) => s.trim()).filter(Boolean)
      // star or spread arguments (`open(*a)`, `openSync(...a)`) hide the mode
      if (parts.some((s) => /^(?:\*|\.\.\.)/.test(s))) return false
      // os.open takes flags (O_WRONLY, O_TRUNC, …): never judged read-only with any
      if (/^os\.open$/.test(full) && parts.length > 1) return false
      // a method `.open(…)` (pathlib, reached through any variable) has no path argument: every positional is the mode
      const onValue = /\.\s*$/.test(code.slice(0, m.index)) // `Path(p).open(…)`, `x[0].open(…)`
      const method = onValue || (/\.open$/.test(full) && !/^(?:os|io|codecs|fs|fs\.promises)\.open$/.test(full))
      const READ_MODE = /^(['"])r[bt]?\1$/ // `r+`, `rb+` write
      for (const [i, s] of parts.entries()) {
        const kw = /^(\w+)\s*=\s*(.*)$/.exec(s)
        if (kw) {
          if (kw[1] === 'mode' ? !READ_MODE.test(kw[2]) : !/^(?:encoding|errors|newline|buffering)$/.test(kw[1])) return false
        } else if ((i > 0 || method) && !READ_MODE.test(s)) return false // a mode that is not a literal read mode
      }
    }
    if (last === 'readFileSync' || last === 'readFile') {
      // options must be a literal encoding or an object literal (a `flag` in it is refused below); a variable or a
      // spread could carry a write flag
      const args = /^\(([^()]*)\)/.exec(rest)
      if (!args || /\.\.\./.test(args[1])) return false
      const comma = args[1].indexOf(',')
      const opts = comma < 0 ? '' : args[1].slice(comma + 1).trim()
      if (opts && !/^(['"])[\w-]+\1$/.test(opts) && !/^\{[^{}]*\}$/.test(opts)) return false
    }
  }
  // fs read calls take a `flag` option ('w+' truncates)
  if (/\bflags?\s*[:=]/.test(code)) return false
  if (py) {
    for (const stmt of code.split(/[\n;]/)) {
      const from = /^\s*from\s+([\w.]+)\s+import\b/.exec(stmt)
      const imp = /^\s*import\s+(.+)$/.exec(stmt)
      if (from && !PY_READ_IMPORTS.has(from[1])) return false
      if (imp && !imp[1].split(',').every((x) => PY_READ_IMPORTS.has(x.trim().split(/\s+as\s+/)[0].trim()))) return false
    }
  } else if (/\bimport\b(?!\s*\()/.test(code)) {
    const mods = [...code.matchAll(/\bimport\b[^;'"]*?(['"])([^'"]+)\1/g)].map((x) => x[2])
    if (!mods.length || mods.some((x) => !JS_READ_MODULES.has(x))) return false
  }
  return true
}

/** Does this code change a file? Read-only code never does; otherwise CODE_WRITES or one of the families (#306). */
const codeWrites = (code, lang) => !readOnlyCode(code, lang) && (CODE_WRITES.test(code) || CODE_WRITE_FAMILIES.test(code))

/**
 * Does inline code name an env file it could write (#353)? Yes when the command names one outside the code (an
 * argument: `python3 - ~/.zshenv <<'EOF'`), or the code holds one as a whole string token: a file-only python
 * script's own tokens (#306), else the string literals of python or JavaScript (#278). A `.env.X` inside a longer
 * string (a `jq '.env.X'` filter the code writes into a script) is text. Code the guard can't split into literals
 * (an f-string, a template `${…}`, a regex, another language) keeps the old reading: a mention anywhere.
 * @param {string[] | null} pyLiterals a file-only python script's string tokens, or null
 */
function codeNamesEnvFile(code, state, lang, pyLiterals) {
  const at = state.raw.indexOf(code)
  if (!code || at < 0) return ENV_FILE_MENTION.test(state.raw)
  if (ENV_FILE_MENTION.test(state.raw.slice(0, at) + '\n' + state.raw.slice(at + code.length))) return true
  let literals = pyLiterals
  if (!literals) {
    const spans = codeTextSpans(code, lang)
    if (!spans) return ENV_FILE_MENTION.test(code)
    literals = spans
      .map(([from, to]) => code.slice(from, to))
      .filter((s) => !/^(?:#|\/\/|\/\*)/.test(s))
      .map((s) => s.replace(/^[rRbBuU]{0,2}('''|"""|['"`])([\s\S]*)\1$/, '$2'))
  }
  return literals.some((v) => isEnvFile(v.trim()))
}

/** Does python code expand globs (so a glob token in it can name the files it writes)? */
const PY_EXPANDS = /\b(?:glob|iglob|rglob|fnmatch|fnmatchcase|walk|listdir|scandir|iterdir)\s*\(|\.match\s*\(/

/** Interpreters whose backtick strings are not string literals (ruby/perl/php run them; python, osascript have none). */
const NO_BACKTICK_STRINGS = /^(?:python[\d.]*|perl|ruby|php|osascript)$/

/** String literals in `code` that name a git config or Claude settings path, as `[match, path]` pairs. */
function codePathLiterals(code, lang) {
  const quotes = NO_BACKTICK_STRINGS.test(lang) ? ['"', "'"] : ['"', "'", '`']
  const out = []
  for (const q of quotes) {
    const body = `[^${q}\\n]*`
    const re = new RegExp(`${q}(${body}(?:\\.git\\/(?:config|worktrees\\/${body})|\\.gitconfig|git\\/config|\\.claude\\/settings${body}|fleet\\.config\\.json|\\.fleet\\/loadout\\.json|fleet-[^/${q}\\n]*\\.config\\.toml|\\.config\\/fleet\\/(?:config\\.json|board-reply\\.pub|loadouts))${body})${q}`, 'g')
    out.push(...code.matchAll(re))
  }
  // A path names the file by a whole segment (`x/fleet.config.json`, `~/.gitconfig`); prose that mentions one
  // (`'reads fleet.config.json'`) is text being edited, not a target (#268)
  return out.filter((m) => PROTECTED_SEGMENT.test(m[1]))
}
const PROTECTED_SEGMENT = /(?:^|\/)(?:\.git\/(?:config|worktrees\/)|\.gitconfig|git\/config|\.claude\/settings|fleet\.config\.json|\.fleet\/loadout\.json|fleet-[^/]*\.config\.toml|\.config\/fleet\/(?:config\.json|board-reply\.pub|loadouts))/

/**
 * Python that can only read and write files (#268): its imports are file and text modules, and outside its string
 * literals and comments it names no process, network or dynamic-code call. Its strings are then data (the source
 * text an edit script writes), so GitHub routes and GraphQL in them are not calls it makes; a protected path it
 * writes is still refused. f-strings run code, so a script with one is never judged this way. JavaScript isn't
 * either: its regex literals make stripping strings unreliable.
 */
const PY_FILE_MODULES = new Set(['re', 'json', 'sys', 'os', 'os.path', 'pathlib', 'glob', 'fnmatch', 'textwrap', 'difflib', 'itertools', 'collections', 'functools', 'string', 'io', 'typing', 'shutil', 'datetime', 'math'])
const PY_CAPABILITY = /\b(?:subprocess|socket|urllib|http|requests|httpx|ctypes|pty|webbrowser|importlib|__import__|eval|exec|execv\w*|execl\w*|compile|getattr|setattr|delattr|globals|locals|vars|breakpoint|modules|system|popen|spawn\w*|posix_spawn\w*|fork\w*|startfile|kill\w*|input|__\w+__)\b/
export function pythonFileOnly(code, literals = []) {
  let bare = ''
  for (let i = 0; i < code.length; ) {
    if (code[i] === '#') {
      while (i < code.length && code[i] !== '\n') i++
      continue
    }
    const lit = /^([rRbBuUfF]{0,2})('''|"""|'|")/.exec(code.slice(i, i + 5))
    if (lit && (lit[1] === '' || !/\w/.test(code[i - 1] ?? ''))) {
      if (/[fF]/.test(lit[1])) return false
      const raw = /[rR]/.test(lit[1])
      const q = lit[2]
      let j = i + lit[0].length
      for (;;) {
        if (j >= code.length) return false // unterminated: not judged
        if (!raw && code[j] === '\\') j += 2
        else if (code.startsWith(q, j)) break
        else if (q.length === 1 && code[j] === '\n') return false
        else j++
      }
      literals.push(code.slice(i + lit[0].length, j))
      bare += '""'
      i = j + q.length
      continue
    }
    bare += code[i]
    i++
  }
  if (PY_CAPABILITY.test(bare)) return false
  for (const stmt of bare.split(/[\n;]/)) {
    const from = /^\s*from\s+([\w.]+)\s+import\b/.exec(stmt)
    const imp = /^\s*import\s+(.+)$/.exec(stmt)
    if (from && !PY_FILE_MODULES.has(from[1])) return false
    if (imp && !imp[1].split(',').every((m) => PY_FILE_MODULES.has(m.trim().split(/\s+as\s+/)[0].trim()))) return false
    if (!from && !imp && /\bimport\b/.test(stmt)) return false
  }
  return true
}

function inspectCode(code, state, depth, lang = '') {
  // Backticks run a command only in ruby, perl and php (in JS they are template strings).
  const backticksRun = /^(?:ruby|perl|php)$/.test(lang)
  if ((lang === 'osascript' ? OSA_READS_CLIPBOARD : CODE_READS_CLIPBOARD).test(code.replace(/\bset\s+the\s+clipboard\s+to\b/gi, ''))) clipboardDeny('inline code')
  // a file-editing script's strings are text it writes, not calls it makes (#268)
  const pyLiterals = []
  const dataOnly = /^python[\d.]*$/.test(lang) && pythonFileOnly(code, pyLiterals)
  if (!dataOnly && OCTOKIT.test(code)) deny('code-github-write', 'inline code calls a GitHub API that changes repo settings or protection')
  const octo = dataOnly ? null : OCTOKIT_ASK.exec(code)
  if (octo) ask(state, prAsk('code-pr-write', octo[1] === 'merge' ? 'merge' : 'approve', null, null, `inline code (pulls.${octo[1]})`))
  if (!dataOnly && GQL_MUTATIONS.test(code)) deny('code-github-write', 'inline code contains a GitHub GraphQL mutation that writes refs or changes repo settings')
  if (!dataOnly && ((/\bmutation\b/.test(code) && /graphql/i.test(code)) || GQL_ASK.test(code))) graphqlCheck(code, 'inline code (GraphQL)', 'code-github-write', state)
  // Writing a git config or Claude settings file from code (open(..., 'a'), writeFileSync, …). A path
  // is a whole string literal: both ends the same quote, and a backtick quotes only in JavaScript (or
  // unknown code), so markdown `fleet.config.json` inside a python string is text, not a path (#178). In a python
  // file-only script a path is one of its own string tokens: a quoted name inside a longer string is text it writes
  // elsewhere, and a glob token names files only when the script expands globs (#306). The code must also write:
  // provably read-only code (every call a known read) never does (#306).
  const pathLiterals = dataOnly
    ? pyLiterals.filter((v) => !/[*?[]/.test(v) || PY_EXPANDS.test(code)).map((v) => [v, v])
    : codePathLiterals(code, lang)
  for (const m of pathLiterals) {
    if ((GIT_CONFIG_PATH.test(m[1]) || CLAUDE_SETTINGS_PATH.test(m[1])) && codeWrites(code, lang)) {
      if (CLAUDE_SETTINGS_PATH.test(m[1])) settingsWriteDeny(m[1])
      deny('git-config-write', `inline code writes ${m[1]} (a git config file can set a credential helper); change git config only with git config <key> <value>`)
    }
  }
  // a link to a protected path made from code (#328)
  // every string literal counts: a link target is often a folder (`.claude`, a credential store), not a protected file
  // (a file-only python script counts too: a link call is not text it writes)
  if (CODE_LINK.test(code)) {
    for (const m of code.matchAll(/(['"`])([^'"`\n]{1,300})\1/g)) if (protectedLinkTarget(m[2], [state.cwd], state)) linkDeny(m[2])
  }
  // A human-only switch (the repo mode, a guard switch, a loadout selector): set in the code's environment, or written
  // into an env file the code holds as a path or the command names; not text inside a longer string (#353, #359)
  let namesEnvFile
  const writesEnvFile = () => CODE_WRITES.test(code) && (namesEnvFile ??= codeNamesEnvFile(code, state, lang, dataOnly ? pyLiterals : null))
  const setsSwitch = (names) => {
    const alt = alternation(names)
    return new RegExp(`\\b(?:${alt})\\b`).test(code) && (codeSetsVar(code, alt) || writesEnvFile())
  }
  if (setsSwitch(REPO_MODE_NAMES)) repoModeDeny()
  if (setsSwitch(GUARD_SWITCH_NAMES)) guardSwitchDeny()
  if (setsSwitch(LOADOUT_ENV_NAMES)) loadoutEnvDeny()
  // The human's gh token in the OS keyring.
  if (/\bkeyring\b/.test(code) && /\b(?:get_password|get_credential|getPassword|findCredentials|gh:github\.com)\b/.test(code)) {
    deny('keychain', 'inline code reads the OS keyring (it holds the human\'s GitHub login)')
  }
  const writeVerb = !dataOnly && /\b(?:POST|PUT|PATCH|DELETE)\b/i.test(code)
  if (writeVerb) {
    for (const m of code.matchAll(/["'`]([^"'`\n]*\b(?:repos|orgs)\/[^"'`\n]*)["'`]/g)) {
      const path = normalizeGithubPath(m[1])
      // the body is code, not key=value lines: a review or a dispatch there is asked, never read
      if (restAsk(path, `body=${UNKNOWN}`, 'inline code', state)) continue
      const reason = sensitiveRest(path, 'POST', '')
      if (reason) deny('code-github-write', `inline code sends a write to ${reason}`)
    }
  }
  // Only when the code touches the process environment (a file being edited may mention the names).
  if (codeSetsVar(code, FORGED_NAMES)) deny('forged-ci-env', 'inline code sets a variable only GitHub Actions sets (GITHUB_*, RUNNER_*, CI-only lane variables), faking the CI context')
  // Ruby/perl/php backticks run their contents.
  if (backticksRun) for (const m of code.matchAll(/`([^`]*)`/g)) walk(m[1], state, depth + 1)
  // Commands the code starts: the string/list literals inside each process call (subprocess.run,
  // execSync, os.system, …). A string elsewhere in the code (a doc being written) is data, not a
  // command. When a call gets its command from a variable (`subprocess.run(cmd)`), every command-
  // like string and list in the code is checked instead.
  if (/\bdo shell script\b/.test(code)) return scanAllStrings(code, state, depth, true)
  // A call named inside a string literal or comment is text the code writes (a test file's fixture), not a call (#278).
  const quoted = codeTextSpans(code, lang)
  for (const call of code.matchAll(PROC_CALL)) {
    if (quoted?.some(([from, to]) => call.index >= from && call.index < to)) continue
    const inner = callArgs(code, call.index + call[0].length)
    const first = inner.trimStart()
    if (first === '' || /^(?:[A-Za-z_$][\w$.]*\s*[,)]|[A-Za-z_$][\w$.]*\s*$|\*|\.\.\.)/.test(first) || /^[A-Za-z_$][\w$]*\s*(?:\+|\[)/.test(first)) {
      return scanAllStrings(code, state, depth)
    }
    scanAllStrings(inner, state, depth, true)
    // env={'STAGE': 'prod'} / { env: { DOPPLER_CONFIG: 'prd' } } passed to the call
    const env = new Map()
    for (const m of inner.matchAll(/\b(STAGE|DOPPLER_CONFIG|CLOUDFLARE_ACCOUNT_ID|PULUMI_BACKEND_URL)\b['"]?\s*[:=]\s*(?:['"`]([^'"`]*)['"`]|([A-Za-z_$][\w$.]*))/g)) {
      env.set(m[1], m[2] ?? null)
    }
    checkEnv(env, state)
  }
}

/**
 * Where a script's string literals and comments are, as [start, end) spans, for python and JavaScript (#278); null when
 * the guard can't tell for sure: another language, an f-string or a template `${…}` (both run code), a `/` that may start
 * a regex literal, or an unterminated literal. Null keeps the old reading, where every process-call name counts.
 * @param {string} code @param {string} lang
 * @returns {[number, number][] | null}
 */
export function codeTextSpans(code, lang) {
  const py = /^python[\d.]*$/.test(lang)
  const js = /^(?:node|nodejs|deno|bun)$/.test(lang)
  if (!py && !js) return null
  const spans = []
  for (let i = 0; i < code.length; ) {
    const start = i
    if ((py && code[i] === '#') || (js && code.startsWith('//', i))) {
      while (i < code.length && code[i] !== '\n') i++
      spans.push([start, i])
      continue
    }
    if (js && code.startsWith('/*', i)) {
      const end = code.indexOf('*/', i + 2)
      if (end < 0) return null
      i = end + 2
      spans.push([start, i])
      continue
    }
    if (js && code[i] === '/') return null
    const lit = py ? /^([rRbBuUfF]{0,2})('''|"""|'|")/.exec(code.slice(i, i + 5)) : /^()(['"`])/.exec(code[i])
    if (lit && (lit[1] === '' || !/\w/.test(code[i - 1] ?? ''))) {
      if (/[fF]/.test(lit[1])) return null
      const raw = /[rR]/.test(lit[1])
      const q = lit[2]
      let j = i + lit[0].length
      for (;;) {
        if (j >= code.length) return null
        if (!raw && code[j] === '\\') j += 2
        else if (code.startsWith(q, j)) break
        else if (q === '`' && code.startsWith('${', j)) return null
        else if (q.length === 1 && q !== '`' && code[j] === '\n') return null
        else j++
      }
      i = j + q.length
      spans.push([start, i])
      continue
    }
    i++
  }
  return spans
}

/** Process-starting calls in python/node/ruby/perl/php/deno/bun code; the match ends at `(`. */
const PROC_CALL = /\b(?:subprocess\.\w+|os\.(?:system|popen|exec\w*|spawn\w*|posix_spawn\w*)|(?:child_process|cp)\.\w+|exec(?:Sync|File|FileSync)?|spawn(?:Sync)?|system|popen|Popen|getoutput|getstatusoutput|check_output|check_call|Open3\.\w+|IO\.popen|shell_exec|passthru|proc_open|Bun\.spawn(?:Sync)?|Deno\.(?:run|Command)|pty\.spawn|sh\.\w+)\s*\(/g

/** The text between the `(` that ends at `start` and its matching `)`, skipping string literals. */
function callArgs(code, start) {
  let level = 1
  for (let i = start; i < code.length; i++) {
    const c = code[i]
    if (c === '"' || c === "'" || c === '`') {
      let j = i + 1
      while (j < code.length && code[j] !== c) j += code[j] === '\\' ? 2 : 1
      if (j >= code.length) return code.slice(start)
      i = j
      continue
    }
    if (c === '(' || c === '[' || c === '{') level++
    else if (c === ')' || c === ']' || c === '}') {
      level--
      if (level === 0) return code.slice(start, i)
    }
  }
  return code.slice(start)
}

/**
 * Walk string literals that read as a command line, and string lists as argv.
 * @param {boolean} [all] every string (inside a process call the first string is the command)
 */
function scanAllStrings(code, state, depth, all = false) {
  const strings = [...code.matchAll(/"((?:[^"\\\n]|\\.)*)"|'((?:[^'\\\n]|\\.)*)'|`([^`]*)`/g)].map((m) => m[1] ?? m[2] ?? m[3] ?? '')
  for (const s of strings) if (all ? /\S/.test(s) : /^\s*[\w./-]+\s/.test(s)) walkCodeString(s, state, depth)
  for (const m of code.matchAll(/\[([^\[\]]*)\]/g)) {
    const items = [...m[1].matchAll(/"((?:[^"\\\n]|\\.)*)"|'((?:[^'\\\n]|\\.)*)'/g)].map((x) => x[1] ?? x[2])
    if (items.length >= 2) walkCodeString(items.map(shellQuote).join(' '), state, depth)
  }
}

/** Walk a string from inline code as a command; "unreadable" checks look at that string only. */
function walkCodeString(s, state, depth) {
  const outer = state.codeText
  state.codeText = s
  try {
    walk(s, state, depth + 1)
  } finally {
    state.codeText = outer
  }
}

const shellQuote = (s) => `'${String(s).replace(/'/g, `'"'"'`)}'`

// ------------------------------------------------------------------------------- env & args

function checkEnv(env, state) {
  for (const name of env.keys()) {
    if (FORGED_ENV.test(name)) forged(name)
    if (GIT_CONFIG_ENV.test(name)) {
      deny('git-config-env', `${name} injects git config (or unredacts traces) for the command (a credential helper there runs with the human's GitHub credential). Agents never set it`)
    }
    if (HUMAN_ONLY_NAMES.includes(name)) humanOnlyDeny(name)
  }
  if (env.has('STAGE')) checkStage(env.get('STAGE'), 'STAGE', state)
  const config = env.get('DOPPLER_CONFIG')
  if (config && PRD_CONFIG.test(config)) deny('doppler-prd', `DOPPLER_CONFIG=${config} is a prod Doppler config`)
  const project = env.get('DOPPLER_PROJECT')
  if (project && AGENT_ONLY_PROJECT.test(project)) deny('doppler-agent-app', 'DOPPLER_PROJECT names an agent-only project (it holds a wrapper\'s credentials)')
  const account = env.get('CLOUDFLARE_ACCOUNT_ID')
  if (account && state.ctx.prodAccountIds.includes(account)) deny('cloudflare-prod', 'CLOUDFLARE_ACCOUNT_ID is the prod Cloudflare account')
  if (env.has('PULUMI_BACKEND_URL')) {
    const backend = env.get('PULUMI_BACKEND_URL')
    if (backend === null && DEPLOYISH.test(state.raw)) deny('pulumi-hidden', 'PULUMI_BACKEND_URL comes from a variable or substitution the guard cannot read')
    if (backend && isProdBackend(backend, state)) deny('pulumi-prod', 'PULUMI_BACKEND_URL is the prod Pulumi backend')
  }
}

/** `scheme://bucket` of a DIY backend URL (query, path and case dropped). */
const backendBase = (url) => (/^([a-z0-9]+:\/\/[^/?#]*)/i.exec(String(url).trim())?.[1] ?? String(url)).toLowerCase().replace(/\/+$/, '')
/** Same bucket as a configured prod backend, whatever the query/endpoint (M5). */
/** The `endpoint=` host of a DIY backend URL (R2: `<account>.r2.cloudflarestorage.com`), lower case. */
const endpointHost = (url) => {
  const raw = /[?&]endpoint=([^&#]*)/i.exec(String(url))?.[1] ?? ''
  let e = raw
  try {
    e = decodeURIComponent(raw)
  } catch {}
  return e.replace(/^[a-z]+:\/\//i, '').replace(/[/:].*$/, '').toLowerCase()
}
/**
 * A prod state backend: the URL names the prod Cloudflare account (any bucket there), or it is a
 * configured prod bucket. Should the dev and prod buckets share a name, only the dev endpoint counts
 * as dev (`lanes.dev.pulumiBackend`).
 */
function isProdBackend(url, state) {
  const u = String(url).toLowerCase()
  if (state.ctx.prodAccountIds.some((id) => u.includes(id.toLowerCase()))) return true
  if (!state.ctx.prodPulumiBackends.some((b) => backendBase(url) === backendBase(b))) return false
  const dev = (state.ctx.devPulumiBackends ?? []).filter((d) => backendBase(d) === backendBase(url))
  return !dev.some((d) => endpointHost(d) !== '' && endpointHost(d) === endpointHost(url))
}

/** Flags that mean prod in any deploy tool. */
function checkArgs(args, state) {
  const stage = flagValue(args, ['--stage'])
  if (!stage) return
  if (stage.known && normalizeStage(stage.text) !== 'dev-platform' && boardCardCommand(args, state)) return
  checkStage(stage.known ? stage.text : null, '--stage', state)
}

/** The board CLI's subcommands that read or label a card; `--stage` there names a lane, nothing deploys (#379). */
const BOARD_CARD_SUBCOMMANDS = new Set(['land', 'verdict', 'comment', 'move', 'read', 'list'])
/** Board flags whose value is only data for the card, so it may be unreadable. */
const BOARD_DATA_FLAGS = new Set(['--sha', '--url', '--body', '--body-file'])
const DEPLOYISH_ALL = new RegExp(DEPLOYISH.source, 'gi')
const deployWords = (text) => (String(text).match(DEPLOYISH_ALL) ?? []).length

/**
 * `board <card subcommand> … --stage prod` (or `…/fleet/bin/board`): fleet's board CLI labelling a card. Only when
 * the program, subcommand and stage are readable (other words too, but the values of --sha/--url/--body/--body-file)
 * and the whole command line holds no deploy word outside this command's own arguments (a
 * chain, substitution or assignment that deploys keeps the stage check); when in doubt it is not the board.
 * @param {Arg[]} args argv (program first)
 */
function boardCardCommand(args, state) {
  const [head, ...a] = args
  if (!head?.known || !(head.text === 'board' || /\/fleet\/bin\/board$/.test(head.text))) return false
  // an unreadable word only as the value of a flag that carries data (`--sha $(git rev-parse HEAD)`); the guard
  // still judges a substitution's own command where it walks it
  const unreadableOk = (x, i) => {
    if (BOARD_DATA_FLAGS.has(a[i - 1]?.known ? a[i - 1].text : '')) return true
    const first = x.pieces?.[0]
    return typeof first === 'string' && [...BOARD_DATA_FLAGS].some((f) => first.startsWith(`${f}=`))
  }
  if (!a.every((x, i) => x.known || unreadableOk(x, i))) return false
  if (!BOARD_CARD_SUBCOMMANDS.has(boardSubcommand(a))) return false
  // typed words only: a deploy word that reaches board through a variable is still counted as outside it
  return deployWords(state.raw) === a.reduce((n, x) => n + deployWords(x.lit ?? ''), 0)
}

/** @param {string | null | undefined} value null = unreadable (variable, substitution) */
function checkStage(value, label, state) {
  if (value === null || value === undefined) {
    if (DEPLOYISH.test(state.raw)) deny('stage-hidden', `${label} comes from a variable or substitution the guard cannot read; spell the stage out`)
    return
  }
  const s = normalizeStage(value)
  if (s === 'dev-platform') deny('stage-dev-platform', `${label}=${value} is the dev account's platform stage; it deploys only from CI on main`)
  if (DENIED_STAGES.has(s)) deny('stage-prod', `${label}=${value} targets the prod stage; prod deploys run only in CI on main`)
}

function mentionsProdAccount(args, state) {
  return state.ctx.prodAccountIds.length > 0 && args.some((x) => state.ctx.prodAccountIds.some((id) => x.text.includes(id)))
}

// ------------------------------------------------------------------------------- credential stores

const HOME = homedir()
const CRED_DIRS = String.raw`(?:\.doppler|\.pulumi|\.config/gh|\.wrangler|\.config/\.wrangler|Library/Preferences/\.wrangler|\.aws|\.cloudflared|\.config/doppler|\.config/fleet/board-reply-key` + CONFIG.credentialDirs.map((d) => `|${escapeRe(d)}`).join('') + ')'
const HOME_PREFIX = String.raw`(?:~|\$HOME|\$\{HOME\}|${HOME.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})`
/** Embedded mentions (inside code strings): `~/.doppler`, `$HOME//./.pulumi`, … */
const CRED_PATH = new RegExp(String.raw`(?:^|[\s=:'"(])${HOME_PREFIX}/(?:\.?/)*${CRED_DIRS}(?:/|$|[\s'")])`)
const CRED_REL = new RegExp(String.raw`^\.?/?${CRED_DIRS}(?:/|$)`)
/** The stores as path segments under the home directory. */
const CRED_SEGMENTS = ['.doppler', '.pulumi', '.config/gh', '.wrangler', '.config/.wrangler', 'Library/Preferences/.wrangler', '.aws', '.cloudflared', '.config/doppler', '.config/fleet/board-reply-key', ...CONFIG.credentialDirs].map((d) => d.split('/'))
const TMP = tmpdir().replace(/\/+$/, '')
const segsOf = (p) => p.split('/').filter(Boolean)
/**
 * Every store as absolute path segments: the home-dir stores, plus any wrapper's token cache in the
 * per-user temp dir (both `/var/…` and `/private/var/…` spellings on macOS).
 */
const ABS_STORES = [
  ...CRED_SEGMENTS.map((s) => [...segsOf(HOME), ...s]),
  ...[...new Set([TMP, TMP.replace(/^\/private(?=\/var\/)/, ''), TMP.startsWith('/var/') ? `/private${TMP}` : TMP])].flatMap((t) => CONFIG.tmpCredentialDirPrefixes.map((p) => [...segsOf(t), `${p}${process.getuid?.() ?? 'x'}`])),
]

/** Bash brace expansion (`~/.{pulumi,x}/c`, nested and sequenced ones too), capped. */
export function expandBraces(text, limit = 64) {
  const s = String(text)
  let depth = 0
  let start = -1
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '\\') i++
    else if (s[i] === '{') {
      if (depth++ === 0) start = i
    } else if (s[i] === '}' && depth > 0 && --depth === 0) {
      const body = s.slice(start + 1, i)
      const parts = []
      let d = 0
      let last = 0
      for (let j = 0; j < body.length; j++) {
        if (body[j] === '{') d++
        else if (body[j] === '}') d--
        else if (body[j] === ',' && d === 0) {
          parts.push(body.slice(last, j))
          last = j + 1
        }
      }
      parts.push(body.slice(last))
      const seq = /^(-?\d+|[a-zA-Z])\.\.(-?\d+|[a-zA-Z])$/.exec(body)
      let alts = parts.length > 1 ? parts : null
      if (!alts && seq) alts = [seq[1], seq[2]]
      if (!alts) continue
      const out = []
      for (const alt of alts) for (const e of expandBraces(s.slice(0, start) + alt + s.slice(i + 1), limit)) if (out.length < limit) out.push(e)
      return out
    }
  }
  return [s]
}

/**
 * A bash glob segment (`*`, `?`, `[…]`) as a regex; a wildcard never matches a leading dot. The segment is
 * command text (a jq filter can land here as a path), so every character is escaped: a bracket expression keeps
 * only its ranges (`-`) and a leading `!`/`^`, and bash's literal `]` right after `[` or `[!` (#272).
 */
function globSegment(seg) {
  let re = ''
  for (let i = 0; i < seg.length; i++) {
    const c = seg[i]
    if (c === '*') re += '.*'
    else if (c === '?') re += '.'
    else if (c === '[') {
      const negate = seg[i + 1] === '!' || seg[i + 1] === '^'
      const start = i + 1 + (negate ? 1 : 0)
      const j = seg.indexOf(']', start + 1)
      if (j === -1) re += '\\['
      else {
        re += `[${negate ? '^' : ''}${seg.slice(start, j).replace(/[\\\]\[^]/g, '\\$&')}]`
        i = j
      }
    } else if (c === '\\' && i + 1 < seg.length) re += escapeRe(seg[++i])
    else re += escapeRe(c)
  }
  let rx
  try {
    rx = new RegExp(`^${re}$`)
  } catch {
    // never expected after the escaping above; a literal compare beats failing every command closed
    return (name) => name === seg
  }
  return (name) => (name.startsWith('.') && !seg.startsWith('.') ? false : rx.test(name))
}

/**
 * Where a path argument lands relative to the credential stores, after expanding `~`/`$HOME` and
 * resolving `//`, `.`, `..` and globs: `inside` a store, an `ancestor` of one (`~`, `~/.config`,
 * `~/Library`), or null.
 * @returns {'inside' | 'ancestor' | null}
 */
export function credentialScope(text, cwd) {
  let verdict = null
  for (const one of expandBraces(text)) {
    const v = scopeOne(one, cwd)
    if (v === 'inside') return 'inside'
    verdict = verdict ?? v
  }
  return verdict
}

function scopeOne(text, cwd) {
  let p = String(text)
  if (/^~(?=\/|$)/.test(p)) p = HOME + p.slice(1)
  else if (/^\$\{?HOME\}?(?=\/|$)/.test(p)) p = p.replace(/^\$\{?HOME\}?/, HOME)
  else if (/^\$\{?TMPDIR\}?(?=\/|$)/.test(p)) p = p.replace(/^\$\{?TMPDIR\}?/, TMP)
  else if (!p.startsWith('/')) {
    if (!cwd || p === '' || /^[a-z][\w+.-]*:\/\//i.test(p) || p.startsWith('$')) return null
    p = resolve(cwd, p)
  }
  // Absolute paths, globs included (`/Users/*/.pulumi`): compare segment by segment with each store, as spelled
  // and through any symlinked folder on the way (#322).
  let ancestor = false
  for (const abs of new Set([resolve(p), realish(resolve(p))])) {
    const segs = segsOf(abs)
    for (const store of ABS_STORES) {
      const n = Math.min(store.length, segs.length)
      let match = true
      for (let i = 0; i < n && match; i++) match = globSegment(segs[i])(store[i])
      if (!match) continue
      if (segs.length >= store.length) return 'inside'
      ancestor = true
    }
  }
  return ancestor ? 'ancestor' : null
}

/**
 * The path with symlinks resolved (#322): the whole path when it exists (a link AT the file counts as its target),
 * else the deepest existing parent's real path plus the rest. Glob characters are left alone. Same path on error.
 */
function realish(abs) {
  if (/[*?[]/.test(abs)) return abs
  try {
    return realpathSync(abs)
  } catch {}
  let dir = abs
  const rest = []
  for (let i = 0; i < 64; i++) {
    const up = dirname(dir)
    if (up === dir) return abs
    rest.unshift(basename(dir))
    dir = up
    try {
      return join(realpathSync(dir), ...rest)
    } catch {}
  }
  return abs
}

/** Candidate paths in one argument: itself and what follows `=` or `:` (`--file=~/.aws/x`). */
const pathCandidates = (text) => [text, ...String(text).split(/[=:]/).slice(1)].filter(Boolean)

// ------------------------------------------------------------------------------- git config files

/** Does `pattern` match this path (after `~`/`$HOME` expansion, `.`/`..`/`//` resolution, and symlinks resolved)? */
function pathMatches(pattern, text, cwd) {
  let p = String(text)
  if (/^~(?=\/|$)/.test(p)) p = HOME + p.slice(1)
  else if (/^\$\{?HOME\}?(?=\/|$)/.test(p)) p = p.replace(/^\$\{?HOME\}?/, HOME)
  const norm = p.startsWith('/') ? resolve(p) : cwd ? resolve(cwd, p) : p.replace(/\/{2,}/g, '/').replace(/(?:^|\/)\.(?=\/)/g, '')
  // also through a symlinked folder, or a symlink at the file itself (#322)
  return pattern.test(norm) || pattern.test(p) || (norm.startsWith('/') && pattern.test(realish(norm)))
}

/** Is this argument a git config file? */
export const isGitConfigPath = (text, cwd) => pathMatches(GIT_CONFIG_PATH, text, cwd)
/** Is this argument a Claude Code settings file (`.claude/settings.json`, `.claude/settings.local.json`)? */
export const isClaudeSettingsPath = (text, cwd) => pathMatches(CLAUDE_SETTINGS_PATH, text, cwd)

const gitConfigWriteDeny = (path) =>
  deny('git-config-write', `writing ${path} (a git config file, where a credential helper or include would run with the human's GitHub credential). Use \`git config <key> <value>\` for ordinary keys`)
const settingsWriteDeny = (path) =>
  BOARD_REPLY_PUB.test(String(path))
    ? boardReplyDeny(`writing ${path}`)
    : deny('settings-write', `writing ${path} (a settings or loadout file): it registers these guard hooks, sets the repo-mode switch or chooses what a session loads; the human edits these files${dietHint(path)}. ${ASK_PATH_HINT}`)
/** Where a config change can still go without the human running code (#324): the ask path, else one plain request. */
const ASK_PATH_HINT =
  "For the repo-root fleet.config.json or .fleet/loadout.json in a repo whose fleet config sets guard.askConfigWrites, use the Edit or Write tool: the human gets one yes/no. Otherwise ask the human for the change in plain words; don't hand them a script."
/**
 * A `/fleet:diet` draft under `.fleet/diet/` that kept the real file's name (#255): name the draft so no tool reads
 * it as config (fleet finds `fleet.config.json` by walking up from the working folder, so a draft under that name
 * would be the live config for anything started there).
 */
export const dietHint = (path) =>
  /(?:^|\/)\.fleet\/diet\//.test(String(path))
    ? '. Name a diet draft so nothing reads it as config: `.fleet/diet/fleet.config.draft.json`, `.fleet/diet/user-config.draft.json`, `.fleet/diet/<name>.json` (diet write.md § Writing)'
    : ''

/** A write to this path is refused when it is a git config or a Claude settings file. */
function checkProtectedWrite(text, state) {
  for (const c of pathCandidates(text)) {
    if (isGitConfigPath(c, state.cwd)) gitConfigWriteDeny(text)
    if (isClaudeSettingsPath(c, state.cwd)) {
      // the one write this command's shape was judged askable for (#324): the human says yes or no
      if (state.configAsk && c === text && realTarget(c, state.cwd) === state.configAsk.real) ask(state, state.configAsk.item)
      else settingsWriteDeny(text)
    }
  }
}

// ------------------------------------------------------------------ asked writes to the repo config (#324)

/**
 * With `guard.askConfigWrites: true` in the repo's fleet config ON DISK, an agent may write the repo-root fleet config
 * and the tree loadout file (`.fleet/loadout.json`) after the human's yes, when the guard can tell exactly what the
 * file will hold: Edit/Write, `cp|mv|install <file> <target>`, or a quoted heredoc `cat > <target>` / `tee <target>`.
 * Everything else (scripts, `sed -i`, an unquoted heredoc, the same names anywhere but the current repo's root,
 * symlinks, the harness settings files, user-level config) stays a deny. The prompt names key paths, never values.
 */
export const ASK_CONFIG_KEY = 'askConfigWrites'
const REPO_CONFIG_NAME = 'fleet.config.json'
const TREE_LOADOUT = '.fleet/loadout.json'
/**
 * Changes that get the loud line: anything under the sections that set what the guard blocks (guard, prod, dev,
 * zones), whose board cards agents trust (repo, github, board), or what fleet tools run or load without asking
 * (board hooks, screenshots, loadouts); and any key, anywhere, named like a command a tool runs.
 */
const LOUD_SECTIONS = ['guard', 'prod', 'dev', 'zones', 'repo', 'github', 'board', 'screenshots', 'loadouts']
const LOUD_LEAF = /(?:command|resolver|render|hook|script)s?$/i
const isLoud = (path) => LOUD_SECTIONS.includes(path.split('.')[0]) || LOUD_LEAF.test(path.split('.').at(-1))
const ASK_CONFIG_HINT = 'write it with Edit/Write (or `cp` a finished file onto it) so the guard can show the change and ask the human'

/** Real path of a write target (folder links resolved; the file itself not followed), or null. */
function realTarget(path, cwd) {
  try {
    const p = String(path)
    if (!cwd || /^[~$]/.test(p)) return null
    const abs = resolve(cwd, p)
    return join(realpathSync(dirname(abs)), basename(abs))
  } catch {
    return null
  }
}

/**
 * The current repo's own config or tree loadout file that `path` is, or null: real path (a symlinked folder counts
 * where it really is, a symlink AT the file never counts), in the repo root of the working folder's repo or of another
 * worktree of the same repo (same git common dir).
 * @param {(args: string[], cwd: string) => string | null} git
 * @returns {{ real: string, top: string, kind: 'config' | 'loadout' } | null}
 */
export function askableConfigFile(path, cwd, git) {
  try {
    const real = realTarget(path, cwd)
    if (!real) return null
    if (existsSync(real) && !lstatSync(real).isFile()) return null
    const top = git(['rev-parse', '--show-toplevel'], dirname(real))
    const here = git(['rev-parse', '--show-toplevel'], cwd)
    if (!top || !here) return null
    // the working folder's repo, or another worktree of the same repo (same git common dir)
    if (realpathSync(top) !== realpathSync(here)) {
      const common = (dir) => git(['rev-parse', '--path-format=absolute', '--git-common-dir'], dir)
      const a = common(dirname(real))
      const b = common(cwd)
      if (!a || !b || realpathSync(a) !== realpathSync(b)) return null
    }
    const rel = relative(realpathSync(top), real)
    if (rel === REPO_CONFIG_NAME) return { real, top: realpathSync(top), kind: 'config' }
    if (rel === TREE_LOADOUT) return { real, top: realpathSync(top), kind: 'loadout' }
    return null
  } catch {
    return null
  }
}

/** Is the ask turned on in this repo's fleet config as it is on disk now? */
export function askConfigOn(top) {
  try {
    return JSON.parse(readFileSync(join(top, REPO_CONFIG_NAME), 'utf8'))?.guard?.[ASK_CONFIG_KEY] === true
  } catch {
    return false
  }
}

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
/** A key name fit for the prompt (an agent wrote it): plain names only. */
const keyName = (k) => (/^[\w.@/-]{1,40}$/.test(k) ? k : '<a key with an unusual name>')
/** Key paths that differ between two JSON values (arrays and scalars are leaves), names only. */
function changedPaths(a, b, prefix = '', out = []) {
  if (isObj(a) || isObj(b)) {
    // an added or removed section is walked too, so a command nested in it is named
    if ((!isObj(a) && a !== undefined) || (!isObj(b) && b !== undefined)) out.push(prefix)
    const A = isObj(a) ? a : {}
    const B = isObj(b) ? b : {}
    for (const k of new Set([...Object.keys(A), ...Object.keys(B)])) changedPaths(A[k], B[k], prefix ? `${prefix}.${k}` : k, out)
  } else if (JSON.stringify(a) !== JSON.stringify(b)) out.push(prefix)
  return out
}

/**
 * The ask item for writing `file` from `before` to `after` (texts), or a deny reason.
 * @param {{ real: string, kind: 'config' | 'loadout' }} file
 * @param {string} how the tool or command, for the prompt
 * @returns {{ item: Ask } | { deny: string }}
 */
export function configWriteAsk(file, before, after, how) {
  const name = file.kind === 'config' ? REPO_CONFIG_NAME : TREE_LOADOUT
  let a
  let b
  try {
    a = before === null || before === '' ? {} : JSON.parse(before)
  } catch {
    return { deny: `${name} on disk is not valid JSON, so the guard can't show what changes; the human fixes it` }
  }
  try {
    b = JSON.parse(after)
  } catch {
    return { deny: `the new ${name} would not be valid JSON; ${ASK_CONFIG_HINT}` }
  }
  if (!isObj(a) || !isObj(b)) return { deny: `${name} must stay a JSON object; ${ASK_CONFIG_HINT}` }
  const keys = new Set([...Object.keys(a), ...Object.keys(b)])
  const added = [...keys].filter((k) => !(k in a)).map(keyName)
  const removed = [...keys].filter((k) => !(k in b)).map(keyName)
  const changed = [...keys].filter((k) => k in a && k in b && JSON.stringify(a[k]) !== JSON.stringify(b[k])).map(keyName)
  const what =
    file.kind === 'config'
      ? `${name}, this repo's settings for the agent fleet, the board and the guard`
      : `${name}, which picks the skills, MCP servers and zones every new session in this worktree loads`
  const lines = [`The agent wants to change ${what} (${how}).`]
  if (!added.length && !removed.length && !changed.length) lines.push('No setting changes: only spacing or key order.')
  if (added.length) lines.push(`Sections added: ${added.join(', ')}.`)
  if (removed.length) lines.push(`Sections removed: ${removed.join(', ')}.`)
  if (changed.length) lines.push(`Sections changed: ${changed.join(', ')}.`)
  const paths = changedPaths(a, b)
  if (file.kind === 'config' && paths.includes(`guard.${ASK_CONFIG_KEY}`)) {
    lines.push(
      `⚠⚠ This changes guard.${ASK_CONFIG_KEY}, the setting that lets agents ask to edit this file at all. Turned off, agents can no longer edit it, even with your yes.`,
    )
  }
  const loud = [...new Set(paths.filter((p) => p && isLoud(p)).map((p) => p.split('.').map(keyName).join('.')))]
  if (loud.length) {
    const shown = loud.slice(0, 8)
    lines.push(
      `⚠ Security-relevant: it changes what the guard blocks, whose board cards agents trust, or a command or loadout that fleet tools run without asking (${shown.join(', ')}${loud.length > shown.length ? `, +${loud.length - shown.length} more` : ''}). Read the values before saying yes.`,
    )
  }
  lines.push(`Values are not shown here; read them in the ${how === 'Write' || how === 'Edit' || how === 'MultiEdit' ? 'change shown with this prompt' : 'command or its source file'}.`)
  if (file.kind === 'config') lines.push(`You are asked because guard.${ASK_CONFIG_KEY} is on in this repo; with it off, agents cannot edit this file.`)
  return { item: { id: 'config-write', kind: 'config', why: `write ${name}`, lines } }
}

/**
 * A Bash command whose whole shape is an askable write of the repo config or tree loadout (#324): optional
 * `cd <dir> &&`, then `cp|mv|install <file> <target>` (no flags) or a quoted heredoc `cat > <target>` / `tee <target>`.
 * Returns null when the shape doesn't match or the ask is off (the walk then denies as before).
 */
function configAskShape(state) {
  try {
    if (!/fleet\.config\.json|\.fleet\/loadout\.json/.test(state.raw) || !state.cwd) return null
    const { commands, errors } = parse(state.raw)
    if (errors.length) return null
    const lit = (w) => (w.length === 1 && w[0].t === 'lit' ? w[0].v : null)
    let dir = state.cwd
    let rest = commands
    if (rest.length === 2 && lit(rest[0].words[0]) === 'cd' && rest[0].words.length === 2 && rest[0].sep === '&&' && !rest[0].redirects.length && !rest[0].heredoc) {
      const to = lit(rest[0].words[1])
      if (!to || /^[~$-]/.test(to)) return null
      dir = resolve(dir, to)
      rest = rest.slice(1)
    }
    if (rest.length !== 1) return null
    const c = rest[0]
    if (c.pipeFrom !== null || c.herestring !== null) return null
    const words = c.words.map(lit)
    if (words.some((w) => w === null)) return null
    let target
    let after
    let how
    if (/^(?:cp|mv|install)$/.test(words[0]) && words.length === 3 && !c.redirects.length && c.heredoc === null && !words.slice(1).some((w) => w.startsWith('-'))) {
      target = words[2]
      const src = resolve(dir, words[1])
      after = () => (existsSync(src) && statSync(src).isFile() ? readFileSync(src, 'utf8') : null)
      how = `${words[0]} from ${promptText(words[1])}`
    } else if (typeof c.heredoc === 'string' && !('heredocSubs' in c) && words[0] === 'cat' && words.length === 1 && c.redirects.length === 1 && c.redirects[0].op === '>') {
      target = lit(c.redirects[0].word)
      after = c.heredoc + '\n'
      how = 'a quoted heredoc via cat >'
    } else if (typeof c.heredoc === 'string' && !('heredocSubs' in c) && words[0] === 'tee' && words.length === 2 && !c.redirects.length) {
      target = words[1]
      after = c.heredoc + '\n'
      how = 'a quoted heredoc via tee'
    } else return null
    if (!target) return null
    const file = askableConfigFile(target, dir, state.ctx.git)
    if (!file || !askConfigOn(file.top)) return null
    const text = typeof after === 'function' ? after() : after
    if (text === null) return { deny: `${promptText(words[1])} is not an existing file, so the guard can't show what the file would hold; ${ASK_CONFIG_HINT}` }
    const before = existsSync(file.real) ? readFileSync(file.real, 'utf8') : null
    const v = configWriteAsk(file, before, text, how)
    if ('deny' in v) return v
    return { real: file.real, item: v.item }
  } catch {
    return null
  }
}

/** Prompt-safe text: one line, short. */
const promptText = (s, n = 60) => String(s).replace(/[\r\n\t]+/g, ' ').slice(0, n)

/** Commands that only read their file arguments. */
const READS_FILES = new Set('cat less more head tail grep egrep fgrep rg ag wc diff cmp stat ls file bat od xxd hexdump md5 md5sum shasum sha1sum sha256sum readlink realpath echo printf git jq yq basename dirname'.split(' '))

/** fleet-update (bin/fleet-update or fleet's scripts/update.mjs), named directly or run through a shell or node. */
const FLEET_UPDATE = /(?:^|\/)(?:fleet-update|fleet\/(?:[^/]+\/)*scripts\/update\.mjs)$/

/**
 * fleet-update moves this account's one install of fleet, guard and extras (its marketplace pointer, the plugins,
 * per-folder records with --cleanup) for every later session: the person says yes to each real run. A dry run or
 * help passes. The program itself refuses a pointer move in an agent session unless it gets --yes.
 */
function checkFleetUpdate(name, a, state) {
  let rest
  if (FLEET_UPDATE.test(name)) rest = a
  else {
    const at = a.findIndex((x) => FLEET_UPDATE.test(x.text))
    if (at < 0) return
    rest = a.slice(at + 1)
  }
  const t = rest.map((x) => x.text)
  if (t.some((x) => /^(?:--dry-run|-h|--help)$/.test(x))) return
  const tag = t.find((x, i) => !x.startsWith('-') && !/^--(?:config-dir|marketplace|source)$/.test(t[i - 1] ?? '')) ?? (t.includes('--keep') ? 'its current release (--keep)' : 'latest')
  const src = t[t.indexOf('--source') + 1]
  const dirs = t.flatMap((x, i) => (t[i - 1] === '--config-dir' ? [x] : []))
  ask(state, {
    id: 'fleet-update',
    kind: 'fleet-update',
    why: `Move this account's fleet, guard and extras install to ${tag}${src && t.includes('--source') ? ` from source ${src}` : ''}${dirs.length ? ` (config ${dirs.join(', ')})` : ''}, for every later session${t.includes('--cleanup') ? '; also remove the per-folder plugin records, guard included (the user-scope guard stays on)' : ''}`,
  })
}

/** Copiers and movers: only their destination is written (`cp .git/config /tmp/x` reads the config). */
const COPIERS = /^(?:cp|gcp|mv|gmv|install|rsync|ditto|scp)$/

/**
 * A command that may write a git config or Claude settings file named in its arguments (cp, tee,
 * sed -i, mv, ln, ed, …). Copiers are checked on the destination only, unless they link (`cp -l`,
 * `cp -s`: writing the link writes the original).
 */
function checkProtectedFileArgs(name, a, state) {
  // Moving a protected file away removes it (#306): its source counts as written for mv, git mv and
  // rsync --remove-source-files.
  if (name === 'git') {
    let i = 0
    while (i < a.length && a[i].text.startsWith('-')) i += /^(?:-C|-c|--git-dir|--work-tree|--namespace)$/.test(a[i].text) ? 2 : 1
    if (a[i]?.text === 'mv') for (const x of a.slice(i + 1)) if (!x.text.startsWith('-')) checkProtectedWrite(x.text, state)
    return
  }
  if (/^g?mv$/.test(name) || (name === 'rsync' && a.some((x) => /^--remove-source-files$/.test(x.text)))) {
    for (const x of a) if (!x.text.startsWith('-')) checkProtectedWrite(x.text, state)
  }
  if (READS_FILES.has(name)) return
  // a package runner (`npx x`, `pnpm exec x`, `pnpm dlx x`, `yarn x`, `bunx x`) writes what x writes
  const runnerAt = /^(?:npx|bunx)$/.test(name) ? 0 : /^(?:pnpm|npm|yarn|bun)$/.test(name) && /^(?:exec|dlx|x)$/.test(a[0]?.text ?? '') ? 1 : -1
  if (runnerAt >= 0) {
    const rest = a.slice(runnerAt)
    const at = rest.findIndex((x) => !x.text.startsWith('-'))
    if (at >= 0 && rest[at].known !== false) return checkProtectedFileArgs(basename(rest[at].text), rest.slice(at + 1), state)
  }
  // prettier only reports with --check/-c/--list-different/-l and no --write/-w
  if (name === 'prettier' && a.some((x) => /^(?:--check|-c|--list-different|-l)$/.test(x.text)) && !a.some((x) => /^(?:--write|-w)$/.test(x.text))) return
  if ((name === 'sed' || name === 'gsed' || name === 'perl') && !a.some((x) => /^(?:-i|--in-place)/.test(x.text) || /^-[a-zA-Z]*i/.test(x.text))) return
  const operands = a.filter((x) => !x.text.startsWith('-'))
  const links = /^g?cp$/.test(name) && a.some((x) => /^-[a-zA-Z]*[ls]/.test(x.text) || /^--(?:link|symbolic-link)$/.test(x.text))
  const copier = COPIERS.test(name) && !links
  const dest = flagValue(a, ['-t', '--target-directory']) ?? operands.at(-1)
  const targets = copier ? (dest ? [dest] : []) : a
  for (const x of targets) checkProtectedWrite(x.text, state)
  if (copier || name === 'ln') {
    // `cp evil .git/` and `cp settings.json .claude/`: the file lands under its own name
    // A destination named like a file (`.fleet/diet/fleet.config.draft.json`) is that file, unless it ends in `/` or is
    // an existing folder; a dot-folder (`.claude`) or a plain name may be a folder.
    const intoDir = dest && (/\/$/.test(dest.text) || !/^[^.][^/]*\.[^/]+$/.test(basename(dest.text)) || isDirectory(dest.text, state.cwd))
    for (const src of operands.slice(0, -1)) if (intoDir) checkProtectedWrite(`${dest.text.replace(/\/+$/, '')}/${basename(src.text)}`, state)
    if (dest && /(?:^|\/)\.git(?:\/worktrees\/[^/]+)?\/?$/.test(dest.text)) gitConfigWriteDeny(`${dest.text} (a .git directory)`)
  }
  // The repo-mode switch written into a file through tee, sed -i, cp, dd, …
  if (state.repoModeWrite && /^(?:tee|sed|gsed|perl|dd|cp|mv|install|ed|ex)$/.test(name) && operands.some((x) => pathCandidates(x.text).some(isEnvFile))) envFileSwitchDeny(state)
}

// ------------------------------------------------------------- links to protected paths (#328)

/**
 * What a link could stand in for, below its target: the tails of the protected paths (`.claude/settings.json` →
 * `settings.json`, `.git/worktrees/<n>/config` → `worktrees/n/config`, `~/.config/fleet/config.json` →
 * `fleet/config.json`). Only candidates: the protected-path matchers decide, so a folder that merely shares a name
 * with nothing protected under it passes. A path spelled through the link with the protected folder's own name
 * (`x/.claude/settings.json`) is caught by the matchers already.
 */
const LINK_PROBES = [
  'settings.json', 'settings.local.json',
  'config', 'config.worktree', 'n/config', 'worktrees/n/config', 'gitconfig',
  'config.json', 'fleet/config.json', 'board-reply.pub', 'fleet/board-reply.pub', 'loadouts/x.json', 'fleet/loadouts/x.json',
  'loadout.json', 'defaults.json', 'fleet-x.config.toml',
]

/** Is this link target a protected file, or a folder a protected file or credential store sits in (real paths)? */
function protectedLinkTarget(text, dirs, state) {
  const raw = String(text)
  if (!raw || raw.startsWith('$') && !/^\$\{?HOME\}?(?=\/|$)/.test(raw)) return null
  const spellings = /^(?:\/|~|\$)/.test(raw) ? [raw] : [...new Set(dirs.filter(Boolean).map((d) => resolve(d, raw)))]
  for (const p of spellings) {
    const cwd = state.cwd
    if (isClaudeSettingsPath(p, cwd) || isGitConfigPath(p, cwd) || credentialScope(p, cwd)) return p
    const base = p.replace(/\/+$/, '')
    if (LINK_PROBES.some((probe) => isClaudeSettingsPath(`${base}/${probe}`, cwd) || isGitConfigPath(`${base}/${probe}`, cwd))) return p
  }
  return null
}

const linkDeny = (target) =>
  deny(
    'protected-link',
    `linking to ${target} (a settings, loadout or git config file, a folder that holds one, or a credential store): a write or read through the link would reach it under another name, and a hard link is the same file. The human makes links like this`,
  )

/** `ln [-s] target… [link]`, `link a b`, `cp -s|-l src… dest`: the targets (#328). */
function checkLinkArgs(name, a, state) {
  const isLn = /^g?ln$/.test(name) || name === 'link'
  const isCpLink = /^g?cp$/.test(name) && a.some((x) => /^-[a-zA-Z]*[ls]/.test(x.text) || /^--(?:link|symbolic-link)$/.test(x.text))
  if (!isLn && !isCpLink) return
  const valued = isLn ? /^(?:-t|--target-directory|-S|--suffix)$/ : /^(?:-t|--target-directory|-S|--suffix|--backup|--reflink|--sparse)$/
  const operands = []
  for (let i = 0; i < a.length; i++) {
    if (valued.test(a[i].text)) i++
    else if (!a[i].text.startsWith('-') || a[i].text === '-') operands.push(a[i].text)
  }
  const tDir = flagValue(a, ['-t', '--target-directory'])?.text
  const targets = tDir || operands.length === 1 ? operands : operands.slice(0, -1)
  const dest = tDir ?? (operands.length > 1 ? operands.at(-1) : '.')
  // a relative symlink target is read from the link's own folder; check that and the working folder
  const destAbs = state.cwd ? resolve(state.cwd, dest) : null
  const linkDir = destAbs && (tDir || /\/$/.test(dest) || operands.length > 2 || isDirectory(destAbs, state.cwd) ? destAbs : destAbs && dirname(destAbs))
  for (const t of targets) {
    const hit = protectedLinkTarget(t, [state.cwd, linkDir], state)
    if (hit) linkDeny(t)
  }
}

/** Inline code that makes a link (`os.symlink`, `os.link`, `Path.symlink_to`, `fs.symlinkSync`, …) to a protected path. */
const CODE_LINK = /(?<![\w$])(?:symlink|symlinkSync|link|linkSync|symlink_to|hardlink_to)\s*\(/

/** Is this (known) path an existing folder? */
function isDirectory(text, cwd) {
  try {
    const p = String(text).replace(/^~(?=\/|$)/, HOME)
    return statSync(p.startsWith('/') ? p : resolve(cwd ?? process.cwd(), p)).isDirectory()
  } catch {
    return false
  }
}

/** `$(find ~ -name credentials.json)`: a file listing over a store (or a parent of one) used as arguments. */
function checkListingSubstitution(src, state, depth) {
  const { commands } = parse(src)
  for (const c of commands) {
    const words = c.words.map((w) => resolveWord(w, state, depth + 1))
    const name = basename(words[0]?.text ?? '')
    if (/^(?:find|gfind|fd|fdfind|ls|locate|mdfind|rg|grep|tree)$/.test(name) && scopeOf(words.slice(1).filter((x) => !x.text.startsWith('-')), state)) {
      recursiveDeny('a file list from a search over the home directory used as arguments')
    }
  }
}

const credDeny = (text) => deny('credential-store', `${text} is (or globs into) a credential store (Doppler/Pulumi/gh/wrangler/AWS logins)${CRED_AUDIT}`)

/** Any argument that points into a credential store under the home directory. */
function checkCredentialPaths(args, state) {
  for (const x of args) {
    if (CRED_PATH.test(x.text)) credDeny(x.text)
    for (const c of pathCandidates(x.text)) if (credentialScope(c, state.cwd) === 'inside') credDeny(x.text)
  }
}

const scopeOf = (args, state) => {
  const zone = args.map((x) => pathCandidates(x.text).map((c) => zoneOf(c, state.cwd, zoneCtx(state))).find(Boolean)).find(Boolean)
  if (zone) deny('zone', `${zone.text} reaches into zone "${zone.zone}", which this session doesn't hold (${heldText(zoneCtx(state))}). ${ZONE_ASK}`)
  return args.some((x) => pathCandidates(x.text).some((c) => credentialScope(c, state.cwd) !== null))
}
const recursiveDeny = (what) => deny('credential-store', `${what} over the home directory (or ~/.config, ~/Library) also reads the credential stores; point it at a narrower folder`)

// ---------------------------------------------------------------------------- zones and MCP (#258)

/**
 * Zones (`zones.<name>: { paths, mcp }` in user or repo config) are folders and MCP servers only a session that holds
 * the zone may use. The launcher marks the holder with `FLEET_ZONES` (comma list); no marker holds nothing, so a
 * hand-made or broken launch fails closed. Separately, a session started on a loadout (`FLEET_LOADOUT`) whose
 * launcher sent `FLEET_MCP` may call only the MCP servers listed there.
 */
const ZONE_ASK = 'A zone is held only by the loadout that owns it: ask your coordinator (or the human) for an agent that holds it; do not retry another way'

/** @param {{ env?: object, zones?: object }} [ctx] */
export function zoneCtx(ctx = {}) {
  const c = ctx.ctx ?? ctx // a walk state or a plain ctx
  const env = c.hookEnv ?? c.env ?? process.env
  const zones = c.zones ?? CONFIG.zones ?? {}
  const held = new Set(String(env.FLEET_ZONES ?? '').split(',').map((x) => x.trim()).filter(Boolean))
  return { env, zones, held }
}
const heldText = (z) => (z.held.size ? `it holds ${[...z.held].join(', ')}` : 'it holds no zone')

/**
 * The unheld zone a path argument reaches: `inside` one of its folders, or (`ancestor: true`) a parent of one, which a
 * recursive reader or a file search would walk into. Globs on either side match by segment.
 * @returns {{ zone: string, text: string, ancestor: boolean } | null}
 */
export function zoneOf(text, cwd, z = zoneCtx()) {
  const names = Object.keys(z.zones).filter((n) => !z.held.has(n))
  if (!names.length) return null
  let p = String(text)
  if (/^~(?=\/|$)/.test(p)) p = HOME + p.slice(1)
  else if (/^\$\{?HOME\}?(?=\/|$)/.test(p)) p = p.replace(/^\$\{?HOME\}?/, HOME)
  else if (!p.startsWith('/')) {
    if (!cwd || p === '' || /^[a-z][\w+.-]*:\/\//i.test(p) || p.startsWith('$')) return null
    p = resolve(cwd, p)
  }
  let found = null
  for (const one of expandBraces(p)) {
    const segs = segsOf(resolve(one))
    for (const name of names)
      for (const zp of z.zones[name].paths ?? []) {
        const zs = segsOf(zp)
        const n = Math.min(zs.length, segs.length)
        let match = true
        for (let i = 0; i < n && match; i++) match = globSegment(zs[i])(segs[i]) || globSegment(segs[i])(zs[i])
        if (!match) continue
        if (segs.length >= zs.length) return { zone: name, text, ancestor: false }
        found ??= { zone: name, text, ancestor: true }
      }
  }
  return found
}

/** Shell arguments inside an unheld zone's folder. */
function checkZonePaths(args, state) {
  const z = zoneCtx(state)
  for (const x of args)
    for (const c of pathCandidates(x.text)) {
      const hit = zoneOf(c, state.cwd, z)
      if (hit && !hit.ancestor) deny('zone', `${x.text} is in zone "${hit.zone}", which this session doesn't hold (${heldText(z)}). ${ZONE_ASK}`)
    }
}

/**
 * The server part of an MCP tool name, as Claude Code and Codex spell it: `mcp__<server>__<tool>`. A server name never
 * holds `__` itself except the remote-devices bridge (`mcp__remote-devices__Claude_Browser__…`), named by its first part.
 */
export const mcpServerOf = (toolName) => /^mcp__(.+?)__/.exec(String(toolName))?.[1] ?? null

/** Claude Code's tool-name form of a server name: anything outside [A-Za-z0-9_-] becomes `_`. */
export const mcpNameForm = (name) => String(name).replace(/[^A-Za-z0-9_-]/g, '_')

/**
 * The zone and loadout checks for one MCP tool call.
 * @returns {{ decision: 'deny', id: string, why: string } | null}
 */
export function checkMcpAccess(toolName, ctx = {}) {
  const server = mcpServerOf(toolName)
  if (!server) return null
  const z = zoneCtx(ctx)
  for (const [name, zone] of Object.entries(z.zones)) {
    if (z.held.has(name)) continue
    if ((zone.mcp ?? []).some((m) => mcpNameForm(m) === server || globSegment(mcpNameForm(m))(server))) {
      return { decision: 'deny', id: 'zone', why: `\`${toolName}\` is a server of zone "${name}", which this session doesn't hold (${heldText(z)}). ${ZONE_ASK}` }
    }
  }
  // FLEET_MCP missing (not empty): a launcher older than #258 or a hand-started session, not limited
  if (!z.env.FLEET_LOADOUT || z.env.FLEET_MCP === undefined) return null
  const list = String(z.env.FLEET_MCP).split(',').map((x) => x.trim()).filter(Boolean)
  if (list.includes('*') || list.some((m) => mcpNameForm(m) === server)) return null
  return {
    decision: 'deny',
    id: 'loadout-mcp',
    why: `\`${toolName}\`: server "${server}" is not in this session's loadout (${z.env.FLEET_LOADOUT}: ${list.length ? list.join(', ') : 'no servers'}). Ask your coordinator for an agent whose loadout has it; never widen your own`,
  }
}

/** `find ~ … -exec cat {} \;`: find over a parent of a store that runs something on each file. */
function checkFind(a, state) {
  const roots = []
  for (const x of a) {
    if (/^[-(!]/.test(x.text) && !['-H', '-L', '-P'].includes(x.text)) break
    roots.push(x)
  }
  if (scopeOf(roots, state) && a.some((x) => /^-(?:exec|execdir|ok|okdir|delete|fprint\w*|fls)$/.test(x.text))) recursiveDeny('`find … -exec`')
}

/** `find ~/.config … | xargs cat`: a listing over a parent of a store fed to xargs. */
function checkListingIntoXargs(state, depth) {
  for (let c = state.pipeFrom; c; c = c.pipeFrom) {
    const words = c.words.map((w) => resolveWord(w, state, depth))
    if (/^(?:find|fd|ls|rg|grep|tree|gfind)$/.test(basename(words[0]?.text ?? '')) && scopeOf(words.slice(1), state)) recursiveDeny('a file listing piped into xargs')
  }
}

/** Recursive readers and archivers over a parent of a store. */
function checkRecursiveRead(name, a, state) {
  const flags = a.filter((x) => x.text.startsWith('-')).map((x) => x.text)
  const short = (letters) => flags.some((f) => /^-[a-zA-Z]+$/.test(f) && [...letters].some((l) => f.includes(l)))
  const recursive = {
    grep: () => short('rR') || flags.some((f) => /^--(?:recursive|dereference-recursive|directories=recurse)$/.test(f)),
    egrep: () => short('rR') || flags.includes('--recursive'),
    rg: () => flags.some((f) => /^(?:--hidden|-uu+|-\.|--no-ignore-dot)$/.test(f) || /^-[a-zA-Z]*u[a-zA-Z]*u/.test(f)),
    ag: () => flags.some((f) => /^(?:--hidden|-u|--unrestricted)$/.test(f)),
    tar: () => true,
    zip: () => true,
    rsync: () => true,
    ditto: () => true,
    cp: () => short('rRa'),
    scp: () => short('r'),
  }[name]
  if (recursive?.() && scopeOf(a.filter((x) => !x.text.startsWith('-')), state)) recursiveDeny(`\`${name}\``)
}

// ------------------------------------------------------------------------------- gh

/** gh flags that take a value, so their value is not mistaken for a subcommand. */
const GH_VALUE_FLAGS = ['-R', '--repo', '-b', '--body', '-F', '--body-file', '-t', '--title', '-B', '--base', '-H', '--head', '--hostname', '-r', '--ref', '-a', '--assignee', '-l', '--label', '-m', '--milestone', '-e', '--env', '-o', '--org', '--subject', '-A', '--author-email', '--match-head-commit', '-j', '--job']

function positionals(a, valueFlags) {
  const out = []
  for (let i = 0; i < a.length; i++) {
    const t = a[i].text
    if (t === '--') {
      out.push(...a.slice(i + 1))
      break
    }
    if (t.startsWith('-') && t.length > 1) {
      if (valueFlags.includes(t)) i++
      continue
    }
    out.push(a[i])
  }
  return out
}

function checkGh(a, state, depth) {
  const pos = positionals(a, GH_VALUE_FLAGS.filter((f) => f !== '-a' && f !== '-r'))
  const [group, sub] = pos
  if (!group) return
  // `gh api`'s second word is its endpoint, not a subcommand: checkGhApi judges what it can read of it (#369).
  if (!group.known || (sub && !sub.known && group.text !== 'api')) {
    deny('gh-hidden', 'the gh subcommand comes from a variable or substitution, so the guard cannot see what it does')
  }
  const g = group.text
  const s = sub?.text
  const has = (...names) => a.some((x) => names.includes(x.text) || names.some((n) => n.startsWith('--') && x.text.startsWith(`${n}=`)))
  const repo = flagValue(a, ['-R', '--repo'])
  if (g === 'pr' && s === 'merge') {
    const admin = has('--admin')
    const auto = has('--auto')
    ask(state, prAsk('gh-pr-merge', 'merge', pos[2], repo, '`gh pr merge`', { admin, auto }))
  }
  if (g === 'pr' && s === 'review' && (has('--approve', '-a') || hasShort(a, 'a', 'bF'))) {
    ask(state, prAsk('gh-pr-approve', 'approve', pos[2], repo, '`gh pr review --approve`'))
  }
  if (g === 'auth' && s === 'status' && (has('-t', '--show-token') || hasShort(a, 't', 'h'))) {
    deny('gh-auth', '`gh auth status --show-token` prints the human\'s GitHub token')
  }
  if (g === 'config' && (s === 'get' || s === 'set')) {
    const key = positionals(a, ['-h', '--host']).at(2)
    if (!key || !key.known || /token|oauth|password|secret|user/i.test(key.text)) {
      deny('gh-auth', `\`gh config ${s} ${key?.text ?? ''}\` reads or changes the human's GitHub login`)
    }
  }
  if (g === 'run' && ['rerun', 'cancel'].includes(s)) {
    const run = pos[2]
    const failed = has('--failed')
    const job = flagValue(a, ['-j', '--job'])
    ask(state, {
      id: `gh-run-${s}`,
      kind: 'run',
      action: s,
      run: run?.text ?? null,
      job: job?.text ?? null,
      repo: repo?.text ?? null,
      why: `\`gh run ${s}${failed ? ' --failed' : ''}\` ${s === 'rerun' ? 're-runs' : 'cancels'} workflow run ${run?.text ?? '(picked interactively)'}${job ? ` (job ${job.text})` : ''}`,
    })
  }
  if (g === 'auth' && ['token', 'login', 'switch', 'refresh', 'setup-git', 'logout', 'git-credential'].includes(s)) {
    deny('gh-auth', `\`gh auth ${s}\` reads or changes the human's GitHub login`)
  }
  if ((g === 'secret' || g === 'variable') && ['set', 'delete', 'remove'].includes(s)) deny('gh-secret-write', `\`gh ${g} ${s}\` changes Actions ${g}s`)
  if (g === 'repo' && ['edit', 'delete', 'rename', 'archive', 'unarchive', 'transfer'].includes(s)) deny('gh-repo-settings', `\`gh repo ${s}\` changes repository settings`)
  if (g === 'repo' && s === 'sync' && pos[2]) deny('gh-repo-sync', '`gh repo sync <repo>` overwrites a remote branch')
  if (g === 'repo' && s === 'deploy-key' && ['add', 'delete'].includes(pos[2]?.text)) deny('gh-repo-settings', 'deploy keys grant push access')
  if (g === 'alias' && ['set', 'import', 'delete'].includes(s)) deny('gh-alias', 'gh aliases can hide a merge/approve behind another name')
  if (g === 'workflow' && ['enable', 'disable'].includes(s)) {
    deny('gh-workflow-switch', `\`gh workflow ${s}\` switches a workflow on or off for everyone (a repo setting); the human does that`)
  }
  if (g === 'workflow' && s === 'run') {
    const ref = flagValue(a, ['-r', '--ref'])
    const inputs = []
    let stdinInputs = false
    for (let i = 0; i < a.length; i++) {
      const t = a[i].text
      if (['-f', '-F', '--field', '--raw-field'].includes(t)) inputs.push(a[++i] ?? { text: '', known: false })
      else if (/^--(?:raw-)?field=/.test(t)) inputs.push({ text: t.replace(/^--(?:raw-)?field=/, ''), known: a[i].known })
      else if (/^-[fF]./.test(t)) inputs.push({ text: t.slice(2), known: a[i].known })
      else if (t === '--json') stdinInputs = true
    }
    const wf = positionals(a, [...GH_VALUE_FLAGS.filter((f) => f !== '-a'), '-f', '--field', '--raw-field'])[2]
    const fields = inputs.map((x) => (x.known ? x.text : `${x.text.replace(/=.*$/s, '')}=(unreadable)`))
    if (stdinInputs) fields.push('(more inputs as JSON on stdin)')
    if (!stdinInputs && inputs.every((x) => x.known) && isPlanOnly(fields)) return
    ask(state, {
      id: 'gh-workflow-run',
      kind: 'workflow',
      workflow: wf?.text ?? null,
      ref: ref?.text ?? null,
      inputs: fields,
      repo: repo?.text ?? null,
      why: `\`gh workflow run\` dispatches ${wf?.text ?? '(a workflow picked interactively)'} on ${ref?.text ?? 'the default branch (main)'}${fields.length ? ` with ${fields.join(' ')}` : ' with no inputs'}`,
    })
  }
  if (g === 'api') return checkGhApi(a.slice(a.indexOf(group) + 1), state)
}

/**
 * Workflow inputs that make a dispatch a plan or dry run (no prompt): `plan_only=true`, `dry_run=true`,
 * `dry-run=true`, `plan=true`, `execute=false`. Any other input alongside is fine; a value the guard
 * can't read is not.
 * @param {string[]} fields `key=value`
 */
export function isPlanOnly(fields) {
  return fields.some((f) => /^(?:plan[_-]?only|dry[_-]?run|plan)=(?:true|1|yes)$/i.test(f.trim()) || /^execute=(?:false|0|no)$/i.test(f.trim()))
}

/** An ask for a PR merge or approval; the hook looks the PR up (title, base, changed gate files). */
function prAsk(id, verb, target, repo, via, { admin = false, auto = false } = {}) {
  const pr = target ? (target.known ? target.text : `${target.text} (unreadable)`) : null
  const repoText = repo ? repo.text : null
  const flags = [admin && '--admin', auto && '--auto'].filter(Boolean).join(' ')
  return {
    id,
    kind: 'pr',
    via,
    verb,
    pr: target?.known ? target.text : null,
    repo: repo?.known ? repo.text : null,
    admin,
    auto,
    why: `${via}${flags ? ` ${flags}` : ''} ${verb === 'merge' ? 'merges' : 'approves'} ${pr ? `PR ${pr}` : "the current branch's PR"}${repoText ? ` in ${repoText}` : ''}`,
  }
}

/**
 * A one-letter flag inside a short-flag cluster (`-ab lgtm` = `-a -b lgtm`). Scanning stops at the
 * first letter that takes a value (`-ba` is `-b a`).
 * @param {string} letter @param {string} valueLetters
 */
function hasShort(a, letter, valueLetters) {
  for (const x of a) {
    if (!/^-[a-zA-Z]{2,}/.test(x.text)) continue
    for (const ch of x.text.slice(1)) {
      if (ch === letter) return true
      if (valueLetters.includes(ch) || !/[a-zA-Z]/.test(ch)) break
    }
  }
  return false
}

function checkGhApi(a, state) {
  let method = null
  let endpoint = null
  const fields = []
  let input = false
  // `repos/o/r/$x` unquoted, a flag's value too: it could split into `../pulls/1/merge -X PUT` (#369)
  for (const x of a) if (x.split) hiddenFlag(x.text, true)
  for (let i = 0; i < a.length; i++) {
    const x = a[i]
    const t = x.text
    if (t === '-X' || t === '--method') {
      method = a[i + 1] ?? { text: '', known: false }
      i++
    } else if (t.startsWith('-X') && t.length > 2) method = { text: t.slice(2), known: x.known }
    else if (t.startsWith('--method=')) method = { text: t.slice(9), known: x.known }
    else if (['-f', '-F', '--field', '--raw-field'].includes(t)) {
      fields.push({ ...(a[i + 1] ?? { text: '', known: false }), typed: t === '-F' || t === '--field' })
      i++
    } else if (/^(?:--field|--raw-field)=/.test(t)) fields.push({ text: t.replace(/^--(?:raw-)?field=/, ''), known: x.known, typed: t.startsWith('--field=') })
    else if (/^-[fF]./.test(t)) fields.push({ text: t.slice(2), known: x.known, typed: t[1] === 'F' })
    else if (t === '--input' || t.startsWith('--input=')) {
      input = true
      if (t === '--input') i++
    } else if (['-H', '--header', '-q', '--jq', '-t', '--template', '--hostname', '-p', '--preview', '--cache'].includes(t)) i++
    else if (t.startsWith('-')) {
      // `--$m`: an unreadable flag could be `--method=PUT` or `--input=…` (#369)
      if (!x.known) hiddenFlag(t)
    } else {
      // `"$opts"`: a word that starts unreadable could be (or split into) `-X PUT` (#369)
      if (!x.known && (x.pieces ?? [null]).find((q) => q !== '') == null) hiddenFlag(t)
      if (endpoint === null) endpoint = x
    }
  }
  if (!endpoint) return
  const m = method ? (method.known ? method.text.toUpperCase() : 'UNKNOWN') : fields.length > 0 || input ? 'POST' : 'GET'
  const read = m === 'GET' || m === 'HEAD'
  if (!endpoint.known && !read) deny('gh-api-hidden', `a \`gh api\` ${m === 'UNKNOWN' ? 'request with a method the guard cannot read' : 'write'} to an endpoint the guard cannot read`)
  // A read judges the part of the endpoint the guard can read (#369): the path, when the first unreadable gap
  // comes after its `?` or `#`; null when a gap sits in the path (`..` segments could make it any path).
  const path = endpoint.known ? normalizeGithubPath(endpoint.text) : readablePath(endpoint)
  if (path === null ? fields.length > 0 || input : /(?:^|\/)graphql$/.test(path)) {
    const via = path === null ? '`gh api` (an endpoint the guard cannot read, which could be graphql)' : '`gh api graphql`'
    if (input || fields.some((f) => !f.known || /^[\w.[\]-]*=@/.test(f.text))) {
      deny('gh-graphql-hidden', `${via}: a GraphQL request whose query the guard cannot read (file, stdin or variable); inline it`)
    }
    graphqlCheck(fields.map((f) => f.text).join('\n'), via, 'gh-graphql-write', state)
    return
  }
  if (read) return
  // A field value the guard can't read (a variable, or `-F key=@file`) is marked unknown; so is an --input body.
  const data = fields.map((f) => (!f.known || (f.typed && /^[\w.[\]-]*=@/.test(f.text)) ? f.text.replace(/=.*$/s, `=${UNKNOWN}`) : f.text))
  if (input) data.push(`body=${UNKNOWN}`)
  if (restAsk(path, data.join('\n'), '`gh api`', state)) return
  const reason = sensitiveRest(path, m, data.join('\n'), state)
  if (reason) deny('gh-api-write', `\`gh api -X ${m}\` to ${reason}`)
}

/** A `gh api` word the guard cannot read where a flag could be: it could set the method or a body. */
function hiddenFlag(text, split = false) {
  const what = split ? 'an unquoted expansion the shell may split into more words' : 'a word the guard cannot read'
  deny('gh-api-hidden', `\`gh api … ${text}\`: ${what}, which could add a flag that makes the request a write (\`-X PUT\`, \`--input\`); double-quote it or spell it out`)
}

/**
 * The normalized path of a `gh api` endpoint the guard can only partly read, or null: known when the
 * first unreadable gap comes after the literal `?` or `#` that ends the path (`repos/o/r/contents/p?ref=$sha`).
 * @param {Arg} x
 */
function readablePath(x) {
  let head = ''
  for (const p of x.pieces ?? [null]) {
    if (p === null) break
    head += p
  }
  return /[?#]/.test(head) ? normalizeGithubPath(head) : null
}

/**
 * A REST write the human may approve in a prompt: merge a PR, review one (approving or unreadable),
 * re-run or cancel a workflow run or job, dispatch a workflow (not plan-only) or a repository_dispatch.
 * Returns true when the path is one of those (asked, or passed: a visibly non-approving review, a
 * plan-only dispatch), false otherwise (the deny rules decide).
 * @param {string} path normalized
 * @param {string} data `key=value` lines (UNKNOWN marks unreadable values)
 */
function restAsk(path, data, via, state) {
  const repo = /^repos\/([^/]+\/[^/]+)\//.exec(path)?.[1]
  const repoArg = repo && !repo.includes('{') ? { text: repo, known: true } : null
  let m = /(?:^|\/)pulls\/([^/]+)\/merge$/.exec(path)
  if (m) {
    ask(state, prAsk('api-pr-merge', 'merge', { text: m[1], known: true }, repoArg, via))
    return true
  }
  m = /(?:^|\/)pulls\/([^/]+)\/reviews(?:\/[^/]+(?:\/events)?)?$/.exec(path)
  if (m) {
    const event = lastField(data, 'event')
    const readable = event && !event.includes(UNKNOWN) && !String(data).includes(UNKNOWN)
    if (readable && /^(?:COMMENT|REQUEST_CHANGES)$/i.test(event.trim())) return true
    ask(state, prAsk('api-pr-review', 'approve', { text: m[1], known: true }, repoArg, `${via} (review, event ${readable ? event : 'unreadable'})`))
    return true
  }
  m = /(?:^|\/)actions\/(runs|jobs)\/([^/]+)\/(rerun[\w-]*|cancel|force-cancel)$/.exec(path)
  if (m) {
    const action = m[3].startsWith('rerun') ? 'rerun' : 'cancel'
    const run = m[1] === 'runs' ? m[2] : null
    ask(state, { id: `api-run-${action}`, kind: 'run', action, run, job: run ? null : m[2], repo: repoArg?.text ?? null, why: `${via} ${m[3]} on workflow ${run ? 'run' : 'job'} ${m[2]}` })
    return true
  }
  m = /(?:^|\/)actions\/workflows\/([^/]+)\/dispatches$/.exec(path)
  if (m) {
    const ref = lastField(data, 'ref')
    const lines = String(data).split('\n')
    // `-f inputs[k]=v` (gh api), or the keys of a JSON body's `inputs` object (curl)
    const inputs = lines
      .map((l) => l.trim())
      .filter((l) => /^(?:inputs\[[^\]]+\]|[\w.-]+)=./.test(l) && !/^(?:ref|inputs|body)=/.test(l))
      .map((l) => l.replace(/^inputs\[([^\]]+)\]=/, '$1=').replace(UNKNOWN, '(unreadable)'))
    const unreadable = String(data).includes(UNKNOWN)
    if (!unreadable && isPlanOnly(inputs)) return true
    const shown = inputs.length > 0 ? ` with ${inputs.join(' ')}` : unreadable ? ' with inputs the guard cannot read' : ' with no inputs'
    ask(state, { id: 'api-workflow-dispatch', kind: 'workflow', workflow: m[1], ref, inputs, repo: repoArg?.text ?? null, why: `${via} dispatches workflow ${m[1]} on ${ref ?? '(no ref given)'}${shown}` })
    return true
  }
  if (/^repos\/[^/]+\/[^/]+\/dispatches$/.test(path)) {
    const event = lastField(data, 'event_type')
    const shown = event && !event.includes(UNKNOWN) ? event : 'unreadable'
    ask(state, { id: 'api-repository-dispatch', kind: 'dispatch', event: shown, repo: repoArg?.text ?? null, why: `${via} sends a repository_dispatch (event ${shown}), which starts every workflow listening for it` })
    return true
  }
  return false
}

/**
 * A GitHub REST path as GitHub resolves it: host and `/api/v3` dropped, query/fragment dropped,
 * percent-encoding decoded, `//`, `.` and `..` segments resolved (curl and gh do this before
 * sending), lower-cased, and the `repositories/<id>` alias written as `repos/~/<id>` so the
 * `repos/<owner>/<repo>` rules match it.
 */
export function normalizeGithubPath(p) {
  let s = String(p)
    .replace(/^https?:\/\/[^/]+(?:\/api\/v3)?/i, '')
    .replace(/[?#].*$/, '')
  for (let i = 0; i < 3 && /%[0-9a-f]{2}/i.test(s); i++) {
    try {
      s = decodeURIComponent(s)
    } catch {
      s = s.replace(/%([0-9a-f]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
    }
  }
  const out = []
  for (const seg of s.split('/')) {
    if (seg === '' || seg === '.') continue
    if (seg === '..') out.pop()
    else out.push(seg)
  }
  let path = out.join('/').toLowerCase()
  path = path.replace(/^repositories\/(\d+)(?=\/|$)/, 'repos/~/$1')
  return path
}

/**
 * Which sensitive surface a GitHub REST write hits, or null.
 * @param {string} path normalized (no host, no leading slash)
 * @param {string} method upper case
 * @param {string} data request fields/body text
 */
function sensitiveRest(path, method, data, state) {
  const protectedNames = state?.ctx.protectedBranches ?? PROTECTED_BRANCHES
  const P = [
    [/(?:^|\/)pulls\/[^/]+\/reviews(?:\/|$)/, 'PR reviews (approvals)'],
    [/(?:^|\/)pulls\/[^/]+\/merge$/, 'merge a PR'],
    [/^repos\/[^/]+\/[^/]+\/merges$/, 'merge branches directly'],
    [/(?:^|\/)rulesets(?:\/|$)/, 'rulesets'],
    [/(?:^|\/)branches\/.+\/protection(?:\/|$)/, 'branch protection'],
    [/(?:^|\/)environments(?:\/|$)/, 'deployment environments'],
    [/(?:^|\/)(?:actions|dependabot|codespaces|agents)\/(?:secrets|variables)(?:\/|$)/, 'Actions secrets/variables'],
    [/(?:^|\/)actions\/permissions(?:\/|$)/, 'Actions permissions'],
    [/^repos\/[^/]+\/[^/]+$/, 'repository settings'],
    [/(?:^|\/)(?:collaborators|invitations|keys|hooks|teams)(?:\/|$)/, 'repository access (collaborators, deploy keys, webhooks)'],
    [/(?:^|\/)actions\/(?:runs|jobs)\/[^/]+\/(?:rerun[\w-]*|cancel|force-cancel|approve|pending_deployments|deployment_protection_rule)$/, 'workflow runs (re-run, cancel, approve a deployment; a main run can deploy prod)'],
    [/(?:^|\/)actions\/workflows\/[^/]+\/(?:dispatches|enable|disable)$/, 'workflow dispatch (can deploy prod)'],
    [/^repos\/[^/]+\/[^/]+\/dispatches$/, 'repository_dispatch (starts workflows)'],
    [/(?:^|\/)(?:statuses\/[^/]+|check-runs(?:\/.*)?|check-suites(?:\/.*)?)$/, 'commit statuses / check runs (they satisfy required checks)'],
    [/(?:^|\/)deployments(?:\/|$)/, 'deployments'],
    [/(?:^|\/)branches\/.+\/rename$/, 'renaming a branch'],
    [/^repos\/[^/]+\/[^/]+\/(?:transfer|merge-upstream|topics|vulnerability-alerts|automated-security-fixes|private-vulnerability-reporting|properties\/values)$/, 'repository settings'],
    [/(?:^|\/)actions\/(?:oidc|runners|runner-groups|cache\/usage-policy)(?:\/|$)/, 'Actions OIDC claims / self-hosted runners'],
    [/(?:^|\/)git\/refs\/heads\/(.+)$/, null],
    [/(?:^|\/)contents\//, null],
    [/(?:^|\/)git\/refs$/, null],
  ]
  for (const [re, label] of P) {
    const m = re.exec(path)
    if (!m) continue
    if (label) return label
    if (/git\/refs\/heads\//.test(path) && isProtectedBranch(m[1], protectedNames)) return `the ${m[1]} branch ref`
    // gh and JSON both keep the LAST value of a repeated field (M1).
    if (/(?:^|\/)contents\//.test(path)) {
      const branch = lastField(data, 'branch')
      if (!branch || branch.includes(UNKNOWN) || isProtectedBranch(stripHeads(branch), protectedNames)) return 'file contents on main (the default branch), or on a branch the guard cannot read'
    }
    if (/git\/refs$/.test(path)) {
      const ref = lastField(data, 'ref')
      if (!ref || ref.includes(UNKNOWN) || isProtectedBranch(stripHeads(ref), protectedNames)) return 'the main branch ref (or a ref the guard cannot read)'
    }
  }
  return null
}

/** Marks a request field whose value the guard cannot read. */
const UNKNOWN = '\u0000unknown'
/** The last `key=value` line in a request body (gh and JSON parsers keep the last duplicate). */
const lastField = (data, key) => [...String(data).matchAll(new RegExp(`(?:^|\\n)${key}=([^\\n]*)`, 'g'))].at(-1)?.[1]?.trim() ?? null
const stripHeads = (r) => String(r).replace(/^\+/, '').replace(/^refs\/heads\//, '').replace(/^heads\//, '')

// ------------------------------------------------------------------------------- http

function checkHttp(name, a, state) {
  let method = null
  let hasData = false
  let upload = false
  let forceGet = false
  const urls = []
  const data = []
  for (let i = 0; i < a.length; i++) {
    const t = a[i].text
    if (name === 'curl') {
      if (t === '-X' || t === '--request') {
        method = a[i + 1]?.text ?? ''
        i++
        continue
      }
      if (t.startsWith('--request=')) {
        method = t.slice(10)
        continue
      }
      if (t === '-K' || /^-[a-zA-Z]*K/.test(t) || t === '--config' || t.startsWith('--config=')) {
        deny('curl-config', '`curl -K/--config` reads the URL, method and body from a file the guard cannot see; put them on the command line')
      }
      // Long options: curl takes `--opt value` (and some builds `--opt=value`).
      const long = /^--([a-z][\w-]*)(?:=(.*))?$/s.exec(t)
      if (long) {
        const opt = long[1]
        const takesValue = /^(?:data[\w-]*|json|form[\w-]*|upload-file|url|request|header|output|user-agent|referer|user|cookie|cookie-jar|write-out|max-time|connect-timeout|proxy|range|retry|cert|key|cacert|resolve|connect-to|config|output-dir|variable|expand-[\w-]+|url-query|oauth2-bearer|aws-sigv4|max-filesize|limit-rate|interface|dns-servers|unix-socket|abstract-unix-socket|retry-delay|retry-max-time|speed-time|speed-limit)$/.test(opt)
        const value = long[2] !== undefined ? long[2] : takesValue ? a[++i]?.text ?? '' : null
        if (/^(?:data[\w-]*|json|form[\w-]*)$/.test(opt)) {
          hasData = true
          data.push(value ?? '')
        } else if (opt === 'upload-file') upload = true
        else if (opt === 'get') forceGet = true
        else if (opt === 'url') urls.push(value ?? '')
        else if (opt === 'request') method = value ?? ''
        else if (opt === 'head') method = 'HEAD'
        continue
      }
      // Short options, clustered (`-sSfL`), a value attached (`-d@f`, `-XPUT`) or next.
      if (/^-[^-]/.test(t)) {
        for (let j = 1; j < t.length; j++) {
          const ch = t[j]
          if ('AbcCdDeEFHmorTuUwxXyYzQPt'.includes(ch)) {
            const value = t.slice(j + 1) || (a[++i]?.text ?? '')
            if (ch === 'X') method = value
            else if (ch === 'd' || ch === 'F') {
              hasData = true
              data.push(value)
            } else if (ch === 'T') upload = true
            break
          }
          if (ch === 'G') forceGet = true
          if (ch === 'I') method = method ?? 'HEAD'
        }
        continue
      }
      urls.push(t)
      continue
    } else if (name === 'wget') {
      if (t.startsWith('--method=')) method = t.slice(9)
      else if (t === '--method') method = a[++i]?.text ?? ''
      else if (/^--(?:post|body)-(?:data|file)/.test(t)) {
        hasData = true
        data.push(t.includes('=') ? t.slice(t.indexOf('=') + 1) : a[++i]?.text ?? '')
      }
    } else {
      // httpie / xh: `http POST url field=value`
      if (/^(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/i.test(t)) method = t.toUpperCase()
      else if (!t.startsWith('-') && /[^:]=|:=/.test(t) && !/^https?:/.test(t)) {
        hasData = true
        data.push(t)
      }
    }
    if (/^(?:https?:\/\/)?(?:api\.github\.com\.?|[^/\s]+\/api\/v3|api\.cloudflare\.com\.?)(?::\d+)?\//i.test(t) || /^https?:\/\//i.test(t)) urls.push(t)
  }
  let m = (method ?? (upload ? 'PUT' : hasData ? 'POST' : 'GET')).toUpperCase()
  if (forceGet && !method) m = 'GET'
  for (const url of urls) {
    const u = normalizeUrl(url)
    if (/^https?:\/\/(?:api\.github\.com|[^/]+\/api\/v3)(?:\/|$)/i.test(u)) {
      const path = normalizeGithubPath(u)
      if (/(?:^|\/)graphql$/.test(path)) {
        if (data.some((d) => d.startsWith('@')) && m !== 'GET') deny('http-github-graphql', `a ${name} GraphQL request whose body is a file the guard cannot read`)
        graphqlCheck(data.join('\n'), `\`${name}\` (GraphQL)`, 'http-github-graphql', state)
        continue
      }
      if (m === 'GET' || m === 'HEAD') continue
      const body = data
        .map((d) => (d.startsWith('@') ? `body=${UNKNOWN}` : d))
        .join('\n')
        .replace(/[{},]/g, '\n')
        .replace(/"\s*:\s*"?/g, '=')
        .replace(/"/g, '')
      if (restAsk(path, body, `\`${name} ${m}\``, state)) continue
      const reason = sensitiveRest(path, m, body, state)
      if (reason) deny('http-github-write', `\`${name}\` ${m} to ${reason}`)
    }
    if (/api\.cloudflare\.com/i.test(u) && m !== 'GET' && m !== 'HEAD' && mentionsProdAccount([{ text: u, known: true }], state)) {
      deny('cloudflare-prod', `\`${name}\` ${m} against the prod Cloudflare account`)
    }
    // Pulumi Cloud API: refused where the config requires a self-managed state backend.
    if (/^https?:\/\/api\.pulumi\.com(?:\/|$)/i.test(u)) {
      deny('pulumi-cloud-api', `\`${name}\` ${m} to the Pulumi Cloud API: this repo keeps its state in its own backend (use its deploy command)`)
    }
  }
}

/** `HTTPS://API.GitHub.com.:443/x` → `https://api.github.com/x` (scheme added when missing). */
function normalizeUrl(url) {
  const u = /^[a-z][\w+.-]*:\/\//i.test(url) ? url : `https://${url}`
  const m = /^([a-z][\w+.-]*):\/\/([^/?#]*)(.*)$/is.exec(u)
  if (!m) return u
  const host = m[2].replace(/^[^@]*@/, '').replace(/:\d*$/, '').replace(/\.+$/, '').toLowerCase()
  return `${m[1].toLowerCase()}://${host}${m[3]}`
}

// ------------------------------------------------------------------------------- git

const GIT_VALUE_GLOBALS = ['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--config-env']

function checkGit(a, env, state, depth) {
  let cwd = state.cwd
  const configs = []
  const allEnv = new Map([...state.env, ...env])
  let i = 0
  while (i < a.length) {
    const t = a[i].text
    if (t === '-C') {
      const dir = a[i + 1]
      cwd = dir?.known && cwd ? resolve(cwd, dir.text) : dir?.known && dir.text.startsWith('/') ? dir.text : null
      i += 2
    } else if (t === '-c') {
      configs.push(a[i + 1] ?? { text: '', known: false })
      i += 2
    } else if (t === '--config-env' || t.startsWith('--config-env=')) {
      // `--config-env=<key>=<ENVVAR>`: the value comes from the environment, unreadable here.
      const spec = t === '--config-env' ? a[i + 1]?.text ?? '' : t.slice('--config-env='.length)
      configs.push({ text: `${spec.split('=')[0]}=$${spec.split('=')[1] ?? ''}`, known: false })
      i += t === '--config-env' ? 2 : 1
    } else if (/^--(?:git-dir|work-tree|namespace)=/.test(t)) i += 1
    else if (GIT_VALUE_GLOBALS.includes(t)) i += 2
    else if (t.startsWith('-')) i += 1
    else break
  }
  const sub = a[i]
  if (!sub) return
  const rest = a.slice(i + 1)
  for (const c of configs) checkConfigOverride(c.text, c.known)
  if (!sub.known) {
    if (sensitive(state)) deny('git-hidden', 'the git subcommand comes from a variable or substitution')
    return
  }
  const gitConfigPairs = configs.filter((c) => c.known).map((c) => (c.text.includes('=') ? [c.text.slice(0, c.text.indexOf('=')), c.text.slice(c.text.indexOf('=') + 1)] : [c.text, 'true']))
  const local = { ...state, cwd, gitEnvExtra: allEnv, gitConfigPairs }
  if (sub.text === 'credential' && ['fill', 'approve', 'reject'].includes(rest.find((x) => !x.text.startsWith('-'))?.text)) {
    deny('git-credential', '`git credential fill` prints the stored GitHub password/token')
  }
  if (/^credential-/.test(sub.text)) deny('git-credential', 'a git credential helper prints the stored password')
  switch (sub.text) {
    // Pushes are not checked: main's ruleset refuses a direct push server-side (PR required, no
    // bypass), so a push to main fails there; every other branch is the agent's to push.
    case 'push':
    case 'send-pack':
    case 'http-push':
    case 'subtree':
      return
    case 'config':
      return checkGitConfigCommand(rest)
    case 'clone':
    case 'submodule': {
      // `git clone -c credential.helper=…` writes the key into the new repo's config
      for (let j = 0; j < rest.length; j++) {
        const t = rest[j].text
        if (t === '-c' || t === '--config') checkConfigOverride(rest[j + 1]?.text ?? '', rest[j + 1]?.known ?? false)
        else if (t.startsWith('--config=')) checkConfigOverride(t.slice(9), rest[j].known)
        else if (/^-c./.test(t)) checkConfigOverride(t.slice(2), rest[j].known)
      }
      return
    }
    default: {
      // A git alias: expand it (aliases live in git config, which the agent can't see the effect of).
      if (!/^[a-z][\w-]*$/i.test(sub.text) || !cwd) return
      if (KNOWN_GIT.has(sub.text)) return
      const alias = state.ctx.git(['config', '--get', `alias.${sub.text}`], cwd, gitEnvOf(state, allEnv))
      if (!alias) return
      if (alias.startsWith('!')) return walk(`${alias.slice(1)} ${rest.map((x) => shellQuote(x.text)).join(' ')}`, local, depth + 1)
      const words = splitWords(alias).map((w) => resolveWord(w, local, depth))
      return checkGit([...a.slice(0, i), ...words, ...rest], env, state, depth + 1)
    }
  }
}

const KNOWN_GIT = new Set('add am apply archive bisect blame branch bundle checkout cherry cherry-pick clean clone commit config describe diff difftool fetch format-patch fsck gc grep init log ls-files ls-remote ls-tree merge merge-base mergetool mv notes pull push range-diff rebase reflog remote repack replace reset restore rev-list rev-parse revert rm shortlog show show-ref sparse-checkout stash status submodule switch symbolic-ref tag update-index update-ref worktree cat-file check-ignore count-objects for-each-ref hash-object name-rev var verify-commit help version maintenance'.split(' '))

/**
 * Config keys that run a program with the human's GitHub credential or pull in other config (which
 * could set one): credential helpers, ssh/proxy/askpass commands, includes. Writing any of them (by
 * any spelling of `git config`, `-c`, `--config-env`, `clone -c`) is refused. Reads and unsets are
 * fine. (Push routing keys used to be here too, to stop pushes to main; the ruleset does that now.)
 */
const CREDENTIAL_KEY = /^(?:include\.path|includeif\..+\.path|credential\..+|core\.(?:sshcommand|gitproxy|askpass))$/i

/** Options of `git config` that take a value (so the value is not read as the key). */
const GIT_CONFIG_VALUE_OPTS = ['-f', '--file', '--blob', '--type', '--default', '--value', '--comment', '--url']

/**
 * `git config …` in every syntax: legacy (`git config [-f f] [--add] key value`) and the 2.46+
 * subcommands (`git config set|unset|get|list|edit|rename-section|remove-section`).
 * @param {Arg[]} rest arguments after `config`
 */
function checkGitConfigCommand(rest) {
  const words = []
  let mode = null
  for (let i = 0; i < rest.length; i++) {
    const t = rest[i].text
    if (t === '-e' || t === '--edit') deny('git-config-write', '`git config --edit` opens the config in an editor the guard cannot follow; set keys with git config <key> <value>')
    if (/^--(?:get(?:-all|-regexp|-urlmatch|-color|-colorbool)?|list|unset(?:-all)?|remove-section|rename-section)$/.test(t) || t === '-l') {
      mode = mode ?? 'read'
      continue
    }
    if (GIT_CONFIG_VALUE_OPTS.includes(t)) {
      i++
      continue
    }
    if (t.startsWith('-')) continue
    words.push(rest[i])
  }
  // 2.46+ subcommand syntax
  const verb = words[0]?.known ? words[0].text : null
  if (verb === 'edit') deny('git-config-write', '`git config edit` opens the config in an editor the guard cannot follow')
  if (['get', 'list', 'unset', 'remove-section', 'rename-section'].includes(verb)) return
  if (mode === 'read') return
  const kv = verb === 'set' ? words.slice(1) : words
  if (kv.length < 2) return // a bare key reads it
  const key = kv[0]
  if (!key.known || CREDENTIAL_KEY.test(key.text)) {
    deny('git-config-write', `\`git config\` writing ${key.text} (credential helpers, ssh/askpass commands or includes run with the human's GitHub credential). Ask the human`)
  }
}

/**
 * A one-command config override (`git -c key=value`, `--config-env=key=ENV`, `git clone -c`): the
 * same keys `git config` may not write are refused here too (R4-1). A key the guard can't read is
 * refused.
 */
function checkConfigOverride(pair, known) {
  const text = String(pair)
  const key = text.includes('=') ? text.slice(0, text.indexOf('=')) : text
  if ((!known && /\$/.test(key)) || key === '' || CREDENTIAL_KEY.test(key)) {
    deny('git-config-override', `\`git -c ${text}\`: ${key || 'an unreadable key'} sets a credential helper, an ssh/askpass command or an include (they run with the human's GitHub credential). Run git without it; those keys are the human's`)
  }
}

// ------------------------------------------------------------------------------- doppler

function configOf(a, env) {
  const c = flagValue(a, ['--config', '-c'])
  if (c) return c
  const fromEnv = env.get('DOPPLER_CONFIG')
  return fromEnv ? { text: fromEnv, known: true } : null
}

function checkDoppler(a, env, state) {
  const pos = positionals(a, ['-c', '--config', '-p', '--project', '--scope', '--command', '--token', '--name', '--access', '--max-age', '--config-dir', '--type', '--visibility'])
  if (pos[0]?.text === 'login') deny('doppler-user-login', '`doppler login` creates a Doppler user token that can read prd; the human runs `' + (CONFIG.secretCommands[0] ?? 'secret') + ' login` themselves')
  const config = configOf(a, env)
  if (config && (!config.known || PRD_CONFIG.test(config.text))) deny('doppler-prd', `Doppler config ${config.text} is prod (prd), dev-platform or unreadable; agents use dev configs only`)
  checkAgentProject(a, env)
  if (pos[0]?.text === 'secrets' && ['set', 'delete', 'upload'].includes(pos[1]?.text)) {
    const sub = pos[1].text
    const rest = pos.slice(2)
    if (rest.some((x) => !x.known)) deny('doppler-secrets-hidden', `\`doppler secrets ${sub}\` with a name or value from a variable or substitution; the guard can't see what it writes`)
    if (sub === 'set' && (rest.length !== 1 || rest[0].text.includes('='))) {
      deny('doppler-secret-argv', '`doppler secrets set` with the value on the command line (argv shows in `ps` and the transcript); use `' + SECRET + ' set NAME --from-clipboard`')
    }
    const where = `${flagValue(a, ['--project', '-p'])?.text ?? env.get('DOPPLER_PROJECT') ?? '(folder)'}/${config?.text ?? '(folder)'}`
    ask(state, {
      id: 'doppler-secrets-write',
      kind: 'secret',
      verb: sub,
      target: where,
      why: `\`doppler secrets ${sub}\` ${rest.map((x) => x.text).join(' ')} in ${where} changes Doppler secrets`.replace(/ {2,}/g, ' '),
    })
  }
  if (pos[0]?.text === 'configure' && ['set', 'unset'].includes(pos[1]?.text)) {
    // `configure set config=prd` and `configure set config prd`; also an agent-only project / token=…
    const kv = pos.slice(2)
    for (let i = 0; i < kv.length; i++) {
      const m = /^([\w.]+)(?:=(.*))?$/s.exec(kv[i].text)
      if (!m) continue
      const key = m[1].toLowerCase()
      const value = m[2] !== undefined ? m[2] : kv[i + 1]?.text
      if (m[2] === undefined) i++
      if (/^(?:enclave\.)?config$/.test(key) && (value === undefined || PRD_CONFIG.test(value))) deny('doppler-prd', `\`doppler configure set config ${value ?? ''}\` points this folder at a prod/dev-platform config`)
      if (/^(?:enclave\.)?project$/.test(key) && value !== undefined && AGENT_ONLY_PROJECT.test(value)) deny('doppler-agent-app', '`doppler configure set project` would point this folder at an agent-only project')
      if (key === 'token') deny('doppler-token', '`doppler configure set token` replaces this folder\'s Doppler credential; the human runs `' + (CONFIG.secretCommands[0] ?? 'secret') + ' login`')
    }
  }
}

/** `--project <agent-only project>` is for the wrapper that owns it. */
function checkAgentProject(a, env) {
  const project = flagValue(a, ['--project', '-p'])
  const value = project?.text ?? env.get('DOPPLER_PROJECT') ?? ''
  if (AGENT_ONLY_PROJECT.test(value) || a.some((x) => AGENT_ONLY_PROJECT.test(x.text.split('/')[0]) && x.text.includes('/'))) {
    deny('doppler-agent-app', 'this Doppler project holds a wrapper\'s own credentials; agents never read it or hand them to a command')
  }
}

/** Secret-helper subcommands that write Doppler: each asks first. */
const SECRET_WRITES = new Set(['set', 'create', 'delete', 'rm', 'import', 'create-project'])

function checkSecretCommand(name, a, env, state) {
  if (a.find((x) => !x.text.startsWith('-'))?.text === 'login' && a.some((x) => ['--human', '--user', '--human-login'].includes(x.text))) {
    deny('secret-login-human', `\`${name} login --human\` would install the human's Doppler user login (it can read prd configs); only the human runs \`${name} login\`, in their own terminal`)
  }
  const pos = positionals(a, ['--project', '-p', '--config', '-c', '--generate', '--configs', '--to', '--as', '--key-id', '--bucket', '--account-id'])
  if (pos[0] && !pos[0].known) deny('secret-hidden', `the ${name} subcommand comes from a variable or substitution, so the guard cannot see whether it writes`)
  if (pos[0] && SECRET_WRITES.has(pos[0].text)) return checkSecretWrite(name, pos, a, env, state)
  const config = configOf(a, env)
  if (config && (!config.known || PRD_CONFIG.test(config.text))) deny('doppler-prd', `${name} on Doppler config ${config.text} (prod or dev-platform); agents use dev configs only`)
  checkAgentProject(a, env)
  const ref = a.find((x) => /^[a-z0-9][\w-]*\/[\w-]+$/i.test(x.text) && PRD_CONFIG.test(x.text.split('/')[1]))
  if (ref) deny('doppler-prd', `${name} on ${ref.text} (a prod config); the human runs this`)
}

/**
 * `secret set|create|delete|import|create-project`: one yes/no each. A prod/platform config is fine here: the
 * helper writes it through a temporary Doppler login the human approves in the browser (a second gate), and the
 * checkout keeps no prod credential. Unreadable targets and values on the command line are refused.
 */
function checkSecretWrite(name, pos, a, env, state) {
  const verb = pos[0].text
  const rest = pos.slice(1)
  if (rest.some((x) => !x.known)) deny('secret-hidden', `\`${name} ${verb}\` with a name from a variable or substitution; the guard can't show what it writes`)
  if (rest.some((x) => x.text.includes('='))) deny('secret-value-argv', `\`${name} ${verb}\` with NAME=value: a value never goes on the command line; use --from-clipboard or --generate`)
  checkAgentProject(a, env)
  if (verb === 'create-project') {
    const configs = flagValue(a, ['--configs'])
    if (configs && !configs.known) deny('secret-hidden', `\`${name} create-project --configs\` from a variable`)
    const project = rest[0]?.text ?? '(none given)'
    if (AGENT_ONLY_PROJECT.test(project)) deny('doppler-agent-app', `${project} is an agent-only Doppler project (a wrapper's own credentials)`)
    ask(state, {
      id: 'secret-create-project',
      kind: 'secret',
      verb,
      target: project,
      why: `create the Doppler project ${project}${configs ? ` (configs ${configs.text})` : ''}: a temporary Doppler login you also approve in the browser, revoked when it ends`,
    })
    return
  }
  const config = configOf(a, env)
  if (config && !config.known) deny('doppler-prd', `${name} ${verb} on a Doppler config the guard can't read`)
  const project = flagValue(a, ['--project', '-p'])
  if (project && !project.known) deny('secret-hidden', `${name} ${verb} on a Doppler project the guard can't read`)
  const where = `${project?.text ?? env.get('DOPPLER_PROJECT') ?? '(repo default)'}/${config?.text ?? '(dev)'}`
  const prod = Boolean(config && PRD_CONFIG.test(config.text))
  if (verb === 'import' && prod) deny('secret-import-prod', `\`${name} import\` writes dev configs only (the helper refuses ${config.text}); for prod, \`${name} set NAME --from-clipboard\` one name at a time`)
  if (verb === 'import') rest.splice(0, rest.length, ...rest.map((x) => (x.text === '-' ? { ...x, text: 'from stdin' } : { ...x, text: `from ${x.text}` })))
  const source = a.some((x) => x.text === '--from-clipboard') ? ' from the clipboard' : (flagValue(a, ['--generate'])?.text ? ` (generated ${flagValue(a, ['--generate']).text})` : '')
  const what = { set: 'set', create: 'create', delete: 'delete', rm: 'delete', import: 'import' }[verb]
  ask(state, {
    id: prod ? 'secret-write-prod' : 'secret-write',
    kind: 'secret',
    verb: what,
    target: where,
    prod,
    why: `${what} ${rest.map((x) => x.text).join(' ') || 'secrets'} in Doppler ${where}${source}${prod ? '. PROD: a temporary Doppler login you also approve in the browser, revoked when it ends' : ''}`,
  })
}

// ------------------------------------------------------------------------------- cloudflare & pulumi

function checkWrangler(a, state) {
  const sub = a.find((x) => !x.text.startsWith('-'))
  if (sub?.text === 'login') deny('wrangler-login', '`wrangler login` grants an OAuth token for every Cloudflare account, prod included')
  if (mentionsProdAccount(a, state)) deny('cloudflare-prod', 'wrangler against the prod Cloudflare account')
  const envName = flagValue(a, ['--env', '-e'])
  if (envName?.known && isDeniedStage(envName.text)) deny('cloudflare-prod', `wrangler --env ${envName.text} targets prod`)
}


/** Pulumi subcommands that never touch a stack or state (everything else needs an agent backend). */
const PULUMI_STATELESS = new Set(['whoami', 'version', 'help', 'plugin', 'gen-completion', 'completion', 'schema', 'convert', 'install', 'package', 'about', 'logout'])

/** A backend agents may use: the dev state bucket (lanes.dev.pulumiBackend, D10) or a local file:// one. */
function isAgentBackend(url, state) {
  const u = String(url ?? '').trim()
  if (/^file:\/\//i.test(u)) return true
  if (!/^[a-z0-9]+:\/\//i.test(u) || /^https?:/i.test(u) || isProdBackend(u, state)) return false
  return (state.ctx.devPulumiBackends ?? []).some((d) => backendBase(d) === backendBase(u) && (endpointHost(u) === '' || endpointHost(u) === endpointHost(d)))
}

/**
 * With `pulumiBackendRequired`: agents never use Pulumi Cloud, whatever the machine is logged in to
 * (a short stack name would resolve through the current login, whatever org that reaches). Every
 * pulumi command that touches stacks or state needs an agent backend: PULUMI_BACKEND_URL = the dev
 * bucket or file:// in its env, or a `pulumi login` to one of them earlier in the same command. Logins
 * to Pulumi Cloud or any other backend are refused. whoami/version/plugin/about/help stay allowed.
 */
function checkPulumiBackend(a, pos, state, env) {
  const sub = pos[0]?.text
  if (!sub || a.some((x) => ['--help', '-h', '--version'].includes(x.text))) return
  const dev = (state.ctx.devPulumiBackends ?? [])[0]
  const hint =
    `agents use Pulumi only against the dev state bucket or a local file:// backend: PULUMI_BACKEND_URL='${dev ?? '<lanes.dev.pulumiBackend>'}' on the command ` +
    '(passphrase injected by your secret manager), PULUMI_BACKEND_URL=file://<dir>, or a pulumi login to one of them earlier in the same command; ' +
    'deploys go through the repo\'s deploy command, which sets the backend itself'
  if (sub === 'login') {
    const cloud = flagValue(a, ['--cloud-url', '-c'])
    const target = cloud ?? pos[1] ?? null
    const local = a.some((x) => x.text === '--local' || x.text === '-l')
    if (!local && !(target?.known && isAgentBackend(target.text, state))) deny('pulumi-cloud', `pulumi login to ${target?.text ?? 'Pulumi Cloud'}: ${hint}`)
    state.pulumiAgentLogin = true
    return
  }
  if (sub === 'logout') state.pulumiAgentLogin = false
  if (PULUMI_STATELESS.has(sub)) return
  if (env.has('PULUMI_BACKEND_URL')) {
    const backend = env.get('PULUMI_BACKEND_URL')
    if (backend !== null && isAgentBackend(backend, state)) return
    deny('pulumi-backend', `pulumi ${sub} with PULUMI_BACKEND_URL=${backend ?? '(unreadable)'}: ${hint}`)
  }
  if (state.pulumiAgentLogin) return
  deny('pulumi-backend', `pulumi ${sub} names no state backend, so it would use this machine's current login (whatever that reaches). ${hint}`)
}

function checkPulumi(a, state, env = new Map()) {
  const stacks = []
  const s = flagValue(a, ['--stack', '-s'])
  if (s) stacks.push(s)
  const pos = positionals(a, ['--stack', '-s', '-C', '--cwd', '--target', '-t', '--config-file', '--message', '-m', '--secrets-provider', '--organization', '--org', '-o'])
  if (pos[0]?.text === 'stack' && ['select', 'init', 'rm', 'rename', 'change-secrets-provider', 'export', 'import'].includes(pos[1]?.text) && pos[2]) stacks.push(pos[2])
  for (const st of stacks) {
    if (!st.known) deny('pulumi-hidden', 'a Pulumi stack name from a variable; spell it out')
    const last = st.text.split('/').pop() ?? ''
    if (isDeniedStage(last)) deny('pulumi-prod', `Pulumi stack ${st.text} is prod or dev-platform; those deploy only from CI on main`)
  }
  if (pos[0]?.text === 'login') {
    // Dev and prod state are separate DIY backends. Agents never log into prod state.
    const cloud = flagValue(a, ['--cloud-url', '-c'])
    const url = cloud?.text ?? pos[1]?.text ?? ''
    if (url && isProdBackend(url, state)) deny('pulumi-prod', 'pulumi login to the prod state backend')
  }
  if (mentionsProdAccount(a, state)) deny('cloudflare-prod', 'pulumi with the prod Cloudflare account')
  checkPulumiBackend(a, pos, state, env)
}

// ------------------------------------------------------------------------------- context

/** `aws` against a configured prod profile or account. */
function checkAws(a, state, env) {
  const { awsProfiles, awsAccountIds } = CONFIG.prod
  const at = a.findIndex((x) => /^--profile(?:=|$)/.test(x.text))
  const flag = at === -1 ? null : a[at].text.includes('=') ? a[at].text.split('=')[1] : a[at + 1]?.text
  const profile = flag ?? env.get('AWS_PROFILE') ?? env.get('AWS_DEFAULT_PROFILE')
  if (profile && awsProfiles.includes(profile)) deny('aws-prod', `aws with the prod profile ${profile}`)
  if (a.some((x) => awsAccountIds.some((id) => x.text.includes(id)))) deny('aws-prod', 'aws against the prod account')
}

/** A configured script that applies the merge gate's settings: `<script> --apply` is the human's. */
function checkGateApply(name, a) {
  const words = [name, ...a.map((x) => x.text)]
  const script = CONFIG.gateApplyScripts.find((s) => words.some((w) => w === s || w.endsWith(`/${s}`)))
  if (script && words.includes('--apply')) deny('gh-repo-settings', `\`${script} --apply\` changes the merge gate`)
}

/**
 * Prod identifiers from the repo's platform.config.json: `lanes.prod.cloudflareAccountId` (and
 * `accounts.prod.…`), else the legacy top-level `cloudflareAccountId` (today's account is prod);
 * `lanes.prod.pulumiBackend` (the prod state bucket), any other state bucket
 * under lanes.prod / a platform key / in the prod account (dev-platform's bucket), and
 * `lanes.dev.pulumiBackend` (the dev bucket, D10).
 * @param {string | null | undefined} start directory to search upward from
 */
/** Every DIY state URL (`s3://`, `gs://`, `azblob://`) in a config object, with its key path. */
function stateUrls(node, path = [], out = []) {
  if (typeof node === 'string') {
    if (/^(?:s3|gs|azblob):\/\//i.test(node.trim())) out.push([path, node.trim()])
  } else if (node && typeof node === 'object' && path.length < 8) {
    for (const [k, v] of Object.entries(node)) if (k !== '$comment') stateUrls(v, [...path, k], out)
  }
  return out
}

export function loadPlatformContext(start) {
  const out = {
    prodAccountIds: [...CONFIG.prod.cloudflareAccountIds],
    prodPulumiBackends: [...CONFIG.prod.pulumiBackends],
    devPulumiBackends: [...(CONFIG.dev?.pulumiBackends ?? [])],
    devAccountIds: [...(CONFIG.dev?.cloudflareAccountIds ?? [])],
    ...(CONFIG.prod.pulumiOrgs.length ? { prodPulumiOrgs: [...CONFIG.prod.pulumiOrgs] } : {}),
  }
  let dir = start ? resolve(start) : null
  for (let i = 0; dir && i < 40; i++) {
    const path = join(dir, 'platform.config.json')
    if (existsSync(path)) {
      let config = {}
      try {
        config = JSON.parse(readFileSync(path, 'utf8'))
      } catch {
        return out
      }
      const prod = config?.lanes?.prod ?? config?.accounts?.prod ?? null
      const dev = config?.lanes?.dev ?? config?.accounts?.dev ?? null
      // The state-only account (stateAccount, D11) holds prod state: off-limits like the prod account.
      const ids = [prod?.cloudflareAccountId, prod?.accountId, config?.stateAccount?.cloudflareAccountId]
      if (!prod && config.cloudflareAccountId && config.cloudflareAccountId !== dev?.cloudflareAccountId) ids.push(config.cloudflareAccountId)
      out.prodAccountIds.push(...ids.filter((x) => typeof x === 'string' && /^[0-9a-f]{32}$/i.test(x)))
      out.devAccountIds.push(...[dev?.cloudflareAccountId, dev?.accountId].filter((x) => typeof x === 'string' && /^[0-9a-f]{32}$/i.test(x)))
      // The prod backend (a DIY URL): prod state.
      for (const backend of [prod?.pulumiBackend]) {
        const url = typeof backend === 'string' ? backend : backend?.url
        if (typeof url === 'string' && /^[a-z0-9]+:\/\//i.test(url)) out.prodPulumiBackends.push(url)
      }
      // D10: the dev state bucket (named in hints; same-name buckets are told apart by endpoint)
      for (const backend of [dev?.pulumiBackend]) {
        const url = typeof backend === 'string' ? backend : backend?.url
        if (typeof url === 'string' && /^[a-z0-9]+:\/\//i.test(url)) out.devPulumiBackends.push(url)
      }
      // Every other state bucket the config names is off-limits when it is under lanes.prod, under a
      // key that says platform (dev-platform's bucket lives in the prod account), or names the prod
      // account: found by walking the config, so the field's name doesn't matter.
      for (const [path, url] of stateUrls(config)) {
        if (out.devPulumiBackends.includes(url) || out.prodPulumiBackends.includes(url)) continue
        const inProdAccount = out.prodAccountIds.some((id) => url.toLowerCase().includes(id.toLowerCase()))
        if (path[0] === 'lanes' && (path[1] === 'prod' || /platform/i.test(path.slice(1).join('.')))) out.prodPulumiBackends.push(url)
        else if (inProdAccount || /platform/i.test(path.join('.'))) out.prodPulumiBackends.push(url)
      }
      return out
    }
    const up = dirname(dir)
    if (up === dir) break
    dir = up
  }
  return out
}

/**
 * For the file tools (Read, Grep, Glob, NotebookRead): does this path point into a credential store
 * under the home directory?
 * @param {unknown} p
 */
export function isCredentialPath(p, cwd = null) {
  if (typeof p !== 'string' || !p) return false
  return credentialScope(p, cwd) === 'inside'
}
