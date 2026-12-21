#!/usr/bin/env node
/**
 * PreToolUse: the guard's only asks (#440). The guard is a helper for the person, not a security boundary, so it
 * errs on open: it asks (Claude Code's own yes/no prompt) before two hard-to-undo steps it can spot with near-certainty,
 * and says nothing about anything else.
 *
 *  1. Merging a pull request whose base is `main`: `gh pr merge` (also through `agent-gh`, `secret run --` or
 *     `doppler run --`), the REST merge call (`gh api -X PUT repos/O/R/pulls/N/merge`), the GraphQL
 *     `mergePullRequest` / `enablePullRequestAutoMerge` mutation, and a GitHub MCP server's `merge_pull_request`.
 *     The base is read from the PR; another base passes silently, a base it can't read asks.
 *  2. `gh repo delete` and `gh repo edit --visibility`.
 *
 * It never denies and never answers `allow`. Codex has no yes/no hook answer, so there an ask is a block that sends
 * the agent to the person (`--harness codex`). Its own errors pass: the guard fails open.
 */
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { basename } from 'node:path'

import { isMain } from '../tools/lib/is-main.mjs'

/** Shell tools: Claude Code's Bash, Codex's names for a shell call (#264). */
const SHELL_TOOLS = new Set(['Bash', 'exec_command', 'shell', 'local_shell', 'unified_exec', 'container.exec'])
const BASE = 'main'

/** A shell call's command text: a string, or an argv (`["zsh", "-lc", "<script>"]` is the script). */
export function commandOf(input) {
  const c = input?.command ?? input?.cmd
  if (typeof c === 'string') return c
  if (Array.isArray(c) && c.every((x) => typeof x === 'string')) {
    if (c.length >= 3 && /(?:^|\/)(?:ba|z|da|k)?sh$/.test(c[0]) && /^-[a-z]*c[a-z]*$/.test(c[1])) return c[2]
    return c.join(' ')
  }
  return ''
}

/**
 * The simple commands in a shell line, each as its words: quotes removed, split on `; & | ( ) \` newline`. Text inside
 * quotes stays one word, so a command named in an argument or a message is never read as one. Redirections
 * (`2>/dev/null`, `>f`, `2>&1`, `&>f`, `<<EOF`) and their targets are dropped, so a target is never an argument (#564).
 * @returns {string[][]}
 */
export function segments(line) {
  const out = []
  let words = []
  let word = null
  let target = false // the next word is a redirection's target: dropped
  const end = () => {
    if (word !== null && !target) words.push(word)
    if (word !== null) target = false
    word = null
  }
  /** At a `<` or `>` (or the `&` of `&>`): skips the operator; the target, when there is one, is dropped by end(). */
  const redirect = (i) => {
    if (word !== null && /^\d+$/.test(word)) word = null
    else end()
    while (i + 1 < line.length && /[<>&|]/.test(line[i + 1]) && !(line[i + 1] === '&' && line[i] === '&')) {
      i++
      if (line[i] === '&' && /[\d-]/.test(line[i + 1] ?? '')) {
        while (i + 1 < line.length && /[\d-]/.test(line[i + 1])) i++
        return i
      }
    }
    if (line[i + 1] !== '(') target = true
    return i
  }
  const cut = () => {
    end()
    target = false
    if (words.length) out.push(words)
    words = []
  }
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (ch === "'") {
      const j = line.indexOf("'", i + 1)
      word = (word ?? '') + line.slice(i + 1, j < 0 ? line.length : j)
      i = j < 0 ? line.length : j
    } else if (ch === '"') {
      let s = ''
      for (i++; i < line.length && line[i] !== '"'; i++) s += line[i] === '\\' && i + 1 < line.length ? line[++i] : line[i]
      word = (word ?? '') + s
    } else if (ch === '\\' && i + 1 < line.length) {
      if (line[i + 1] !== '\n') word = (word ?? '') + line[i + 1]
      i++
    } else if (ch === '>' || ch === '<' || (ch === '&' && line[i + 1] === '>')) i = redirect(i)
    else if (/[;&|()`\n]/.test(ch)) cut()
    else if (ch === '$' && line[i + 1] === '(') cut()
    else if (/\s/.test(ch)) end()
    else if (ch === '#' && word === null) {
      while (i + 1 < line.length && line[i + 1] !== '\n') i++
    } else word = (word ?? '') + ch
  }
  cut()
  return out
}

/** gh's arguments in one simple command (`gh …`, `agent-gh …`, behind env assignments or `secret|doppler run --`). */
export function ghArgs(words) {
  let w = [...words]
  for (;;) {
    while (w.length && /^[A-Za-z_]\w*=/.test(w[0])) w.shift()
    if (['env', 'command', 'exec', 'time', 'nohup'].includes(w[0])) w.shift()
    else break
  }
  const prog = basename(w[0] ?? '')
  if ((prog === 'secret' || prog === 'doppler') && w[1] === 'run' && w.includes('--')) return ghArgs(w.slice(w.indexOf('--') + 1))
  if (prog === 'gh') return w.slice(1)
  if (prog === 'agent-gh' && w[1] !== 'git') return w.slice(1)
  return null
}

/** Flags of `gh pr merge` and `gh api` that take a value (so the value is not a positional). */
const MERGE_VALUE = new Set(['-b', '--body', '-F', '--body-file', '-t', '--subject', '--match-head-commit', '-A', '--author-email'])
const API_VALUE = new Set(['-X', '--method', '-H', '--header', '-f', '--raw-field', '-F', '--field', '--input', '-q', '--jq', '-t', '--template', '-p', '--preview', '--cache', '--hostname'])

/** `-R/--repo X` anywhere, removed from the list. */
function takeRepo(args) {
  const rest = []
  let repo = null
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '-R' || args[i] === '--repo') repo = args[++i] ?? null
    else if (args[i].startsWith('--repo=')) repo = args[i].slice(7)
    else rest.push(args[i])
  }
  return { repo, rest }
}

function positionals(args, valueFlags) {
  const out = []
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === '--') {
      out.push(...args.slice(i + 1))
      break
    }
    if (a.startsWith('-')) {
      if (valueFlags.has(a)) i++
      continue
    }
    out.push(a)
  }
  return out
}

/**
 * What one gh call needs asked about, or null.
 * @returns {null | { kind: 'repo', why: string } | { kind: 'merge', how: string, pr?: string, repo?: string|null, rest?: string, graphqlId?: string|null }}
 */
export function ghAsk(args) {
  const { repo, rest } = takeRepo(args)
  const [group, verb] = rest
  // A help call does nothing (#564).
  if (rest.slice(0, rest.includes('--') ? rest.indexOf('--') : rest.length).some((a) => a === '--help' || a === '-h')) return null
  if (group === 'repo' && verb === 'delete') return { kind: 'repo', why: `delete the GitHub repo ${positionals(rest.slice(2), new Set()).at(0) ?? repo ?? '(this one)'}` }
  if (group === 'repo' && verb === 'edit') {
    const vis = rest.findIndex((a) => a === '--visibility' || a.startsWith('--visibility='))
    if (vis >= 0) {
      const to = rest[vis].includes('=') ? rest[vis].split('=')[1] : rest[vis + 1]
      return { kind: 'repo', why: `change the visibility of ${positionals(rest.slice(2), new Set(['--visibility'])).at(0) ?? repo ?? 'this repo'} to ${to ?? '?'}` }
    }
  }
  if (group === 'pr' && verb === 'merge' && !rest.includes('--disable-auto')) return { kind: 'merge', how: 'gh pr merge', pr: positionals(rest.slice(2), MERGE_VALUE)[0], repo }
  if (group === 'api') {
    const a = rest.slice(1)
    const endpoint = (positionals(a, API_VALUE)[0] ?? '').replace(/^\/+/, '').replace(/\?.*$/, '')
    let method = null
    const fields = []
    for (let i = 0; i < a.length; i++) {
      if (a[i] === '-X' || a[i] === '--method') method = (a[i + 1] ?? '').toUpperCase()
      else if (/^--method=/.test(a[i])) method = a[i].slice(9).toUpperCase()
      else if (/^-X./.test(a[i])) method = a[i].slice(2).toUpperCase()
      if (['-f', '-F', '--field', '--raw-field'].includes(a[i])) fields.push(a[i + 1] ?? '')
    }
    const rest_ = endpoint.match(/^repos\/([^/]+)\/([^/]+)\/pulls\/(\d+)\/merge\/?$/)
    if (rest_ && method === 'PUT') return { kind: 'merge', how: 'the REST merge call', pr: rest_[3], rest: `repos/${rest_[1]}/${rest_[2]}/pulls/${rest_[3]}` }
    const text = fields.join('\n')
    if (endpoint === 'graphql' && /\b(?:mergePullRequest|enablePullRequestAutoMerge)\b/.test(text)) {
      const id = text.match(/pullRequestId\s*:\s*\\?"([^"\\]+)/)?.[1] ?? fields.map((f) => f.match(/^(?:id|pullRequestId|prId|pr)=(\S+)$/)?.[1]).find(Boolean) ?? null
      return { kind: 'merge', how: 'the GraphQL merge mutation', graphqlId: id }
    }
  }
  return null
}

/** Read-only gh, for a PR's base. Null on any failure. */
function ghRead(args, cwd) {
  try {
    const r = spawnSync('gh', args, { cwd, encoding: 'utf8', timeout: 6000, stdio: ['ignore', 'pipe', 'pipe'] })
    return r.status === 0 ? r.stdout.trim() : null
  } catch {
    return null
  }
}

/** `{ base, label }` of the PR a merge ask names; base null when it can't be read. */
export function prBase(ask, { cwd, read = ghRead }) {
  if (ask.rest) {
    const out = read(['api', ask.rest, '--jq', '[.base.ref, .number, .title, .base.repo.full_name] | @tsv'], cwd)
    const [base, n, title, repo] = (out ?? '').split('\t')
    return { base: base || null, label: n ? `${repo} #${n} "${title}"` : ask.rest }
  }
  if (ask.graphqlId !== undefined) {
    if (!ask.graphqlId) return { base: null, label: 'a pull request' }
    const q = 'query($id: ID!) { node(id: $id) { ... on PullRequest { baseRefName number title repository { nameWithOwner } } } }'
    const out = read(['api', 'graphql', '-f', `query=${q}`, '-f', `id=${ask.graphqlId}`, '--jq', '.data.node | [.baseRefName, .number, .title, .repository.nameWithOwner] | @tsv'], cwd)
    const [base, n, title, repo] = (out ?? '').split('\t')
    return { base: base || null, label: n ? `${repo} #${n} "${title}"` : ask.graphqlId }
  }
  const args = ['pr', 'view', ...(ask.pr ? [ask.pr] : []), ...(ask.repo ? ['--repo', ask.repo] : []), '--json', 'baseRefName,number,title,url', '--jq', '[.baseRefName, .number, .title, .url] | @tsv']
  const out = read(args, cwd)
  const [base, n, title, url] = (out ?? '').split('\t')
  return { base: base || null, label: n ? `#${n} "${title}" (${url})` : (ask.pr ?? 'this branch\'s PR') }
}

/** The prompt for one merge ask, or null when its base is not main. */
function mergeReason(ask, opts) {
  const { base, label } = prBase(ask, opts)
  if (base && base !== BASE) return null
  return base
    ? `guard: merge ${label} into ${BASE}? (${ask.how}; a merge to ${BASE} deploys to prod)`
    : `guard: merge ${label}? The guard couldn't read its base, so it may be ${BASE} (${ask.how}; a merge to ${BASE} deploys to prod)`
}

/** The prompt for a shell command, or null. */
export function commandAsk(command, opts = {}) {
  const reasons = []
  for (const words of segments(command)) {
    const args = ghArgs(words)
    const ask = args && ghAsk(args)
    if (!ask) continue
    const reason = ask.kind === 'repo' ? `guard: ${ask.why}? This is hard to undo.` : mergeReason(ask, opts)
    if (reason) reasons.push(reason)
  }
  return reasons.length ? reasons.join('\n') : null
}

/** A GitHub MCP server's merge tool (`mcp__<github…>__merge_pull_request`): the prompt, or null. */
export function mcpAsk(toolName, input, opts = {}) {
  if (!/^mcp__.*github.*__merge_pull_request$/i.test(toolName ?? '')) return null
  const n = input?.pullNumber ?? input?.pull_number ?? input?.number
  if (!input?.owner || !input?.repo || !n) return mergeReason({ how: toolName, graphqlId: null }, opts)
  return mergeReason({ how: toolName, pr: String(n), rest: `repos/${input.owner}/${input.repo}/pulls/${n}` }, opts)
}

/** The hook's answer for one event: the JSON to print, or null (no objection). */
export function decide(event, { harness = 'claude', read } = {}) {
  const cwd = typeof event?.cwd === 'string' ? event.cwd : process.cwd()
  const tool = event?.tool_name
  const reason = SHELL_TOOLS.has(tool)
    ? commandAsk(commandOf(event.tool_input), { cwd, read })
    : typeof tool === 'string' && tool.startsWith('mcp__')
      ? mcpAsk(tool, event.tool_input, { cwd, read })
      : null
  if (!reason) return null
  if (harness === 'codex')
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: `${reason}\n\nCodex has no yes/no prompt for a hook, so this waits for the person: show them this and let them run it. Not a refusal of the work.`,
      },
    }
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: reason } }
}

if (isMain(import.meta.url)) {
  try {
    const at = process.argv.indexOf('--harness')
    const harness = at > 1 && process.argv[at + 1] === 'codex' ? 'codex' : 'claude'
    const out = decide(JSON.parse(readFileSync(0, 'utf8')), { harness })
    if (out) process.stdout.write(JSON.stringify(out))
  } catch {}
  process.exit(0)
}
