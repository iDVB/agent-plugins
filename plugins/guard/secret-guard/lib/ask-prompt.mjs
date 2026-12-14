/**
 * The yes/no prompt for an agent-guard ask (`permissionDecision: "ask"`): what the step does, where,
 * and what it changes, so the human can answer without reading the command.
 *
 *   - PR merge / approval: looked up with a read-only `gh pr view` (number, title, base, changed
 *     files). A PR whose base is not a protected branch (main) needs no prompt. When the PR changes a
 *     gate file (GATES in .github/workflows/gate-files.yml, the explicit lines in CODEOWNERS), the
 *     prompt lists them. When the files can't be read, the prompt says so (never silently passes).
 *   - `--admin`: the prompt says it would skip required checks if a ruleset bypass ever comes back.
 *   - workflow dispatch: workflow, ref, inputs. Run re-run / cancel: looked up with `gh run view`.
 *
 * `run(args, cwd)` runs gh read-only and returns stdout, or throws. Injected so this is unit-testable.
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

import { CONFIG } from './config.mjs'

/** Branches where a merge or approval needs the human's yes. */
export const PROTECTED_BASE = new RegExp(
  // `*` in a configured branch matches any run of name characters (`prod-*`).
  `^(?:${['main', 'master', ...CONFIG.protectedBranches].map((b) => b.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[\\w.-]*')).join('|')})$`,
)

/** At most this many lookups per prompt (the hook has a 15 s budget). */
const MAX_LOOKUPS = 3

const clean = (text, max = 90) => {
  const t = String(text ?? '').replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').trim()
  return t.length > max ? `${t.slice(0, max - 1)}…` : t
}

/**
 * The gate-file pattern: GATES from .github/workflows/gate-files.yml under `root` (the same list CI
 * flags in the PR summary). Null when it can't be read.
 * @param {string | null | undefined} start a directory in the checkout
 * @returns {RegExp | null}
 */
export function loadGates(start) {
  let dir = start ? resolve(start) : null
  for (let i = 0; dir && i < 40; i++) {
    const file = join(dir, '.github', 'workflows', 'gate-files.yml')
    if (existsSync(file)) {
      const m = /^\s*GATES:\s*'([^'\n]+)'\s*$/m.exec(readFileSync(file, 'utf8'))
      if (!m) return null
      try {
        return new RegExp(m[1])
      } catch {
        return null
      }
    }
    const up = dirname(dir)
    if (up === dir) break
    dir = up
  }
  return null
}

/**
 * @param {import('./agent-guard.mjs').Ask[]} asks
 * @param {{ run: (args: string[], cwd: string) => string, cwd: string, gates: RegExp | null }} opts
 * @returns {string | null} the prompt text, or null when no item needs a yes (e.g. a merge into a feature branch)
 */
export function askPrompt(asks, { run, cwd, gates }) {
  const lines = []
  let lookups = 0
  const lookup = (args) => {
    if (lookups >= MAX_LOOKUPS) throw new Error('too many lookups in one command')
    lookups++
    return JSON.parse(run(args, cwd))
  }
  for (const a of asks) {
    if (a.kind === 'pr') {
      const item = prLines(a, lookup, gates)
      if (item) lines.push(...item)
    } else if (a.kind === 'run') {
      lines.push(runLine(a, lookup))
    } else if (a.kind === 'workflow') {
      const inputs = a.inputs?.length ? a.inputs.map((x) => clean(x, 60)).join(', ') : 'none'
      lines.push(`• Dispatch workflow ${clean(a.workflow ?? '(picked interactively)')} on ${clean(a.ref ?? 'the default branch (main)')}; inputs: ${inputs}. A run on main can deploy prod.`)
    } else if (a.kind === 'config' && Array.isArray(a.lines) && a.lines.length) {
      // a repo config or tree loadout write (#324): key paths only, never values
      lines.push(`• ${clean(a.lines[0], 200)}`, ...a.lines.slice(1, 12).map((l) => `  ${clean(String(l).trim(), 300)}`))
    } else if (a.kind === 'dispatch') {
      lines.push(`• Send repository_dispatch ${clean(a.event)}${a.repo ? ` to ${clean(a.repo)}` : ''}; every workflow listening for it starts.`)
    } else {
      lines.push(`• ${clean(a.why, 300)}.`)
    }
  }
  if (lines.length === 0) return null
  const who = CONFIG.ownerName ? `${CONFIG.ownerName}'s` : 'your'
  return [`agent-guard: this step needs ${who} yes (the agent runs it for you).`, ...lines].join('\n')
}

function prLines(a, lookup, gates) {
  const verb = a.verb === 'merge' ? 'Merge' : 'Approve'
  const flags = [a.auto && 'auto-merge when checks pass'].filter(Boolean)
  const out = []
  const admin = a.admin ? '  --admin: would skip required checks if a ruleset bypass ever comes back (main has none today, so it skips nothing).' : null
  if (!a.pr && String(a.via ?? '').startsWith('inline code')) {
    out.push(`• ${verb} a PR from inline code (${clean(a.why, 120)}); the guard can't tell which PR.`)
    return out
  }
  let pr
  try {
    pr = lookup(['pr', 'view', ...(a.pr ? [a.pr] : []), ...(a.repo ? ['--repo', a.repo] : []), '--json', 'number,title,baseRefName,headRefName,files,changedFiles,url'])
  } catch (error) {
    out.push(`• ${verb} ${a.pr ? `PR ${clean(a.pr)}` : "the current branch's PR"}${a.repo ? ` in ${clean(a.repo)}` : ''}. Could not look it up (${clean(error instanceof Error ? error.message.split('\n')[0] : error, 120)}), so its base and changed gate files are unknown.`)
    if (admin) out.push(admin)
    return out
  }
  const base = String(pr?.baseRefName ?? '')
  if (base && !PROTECTED_BASE.test(base)) return null
  out.push(`• ${verb} #${pr.number} '${clean(pr.title)}' (${clean(pr.headRefName, 50)} → ${clean(base || 'unknown base', 30)})${flags.length ? `, ${flags.join(', ')}` : ''}.${a.verb === 'merge' && PROTECTED_BASE.test(base) ? ' Merging to main deploys prod.' : ''}`)
  out.push(gateLine(pr, gates))
  if (admin) out.push(admin)
  return out
}

function gateLine(pr, gates) {
  if (!gates) return '  Gate files: unknown (could not read GATES from .github/workflows/gate-files.yml).'
  const files = Array.isArray(pr.files) ? pr.files.map((f) => String(f?.path ?? '')).filter(Boolean) : null
  if (!files) return '  Gate files: unknown (could not read the PR\'s changed files).'
  const hit = files.filter((f) => gates.test(f))
  const total = Number(pr.changedFiles ?? files.length)
  const partial = total > files.length ? ` (only the first ${files.length} of ${total} files were checked)` : ''
  if (hit.length === 0) return `  No gate files changed${partial}.`
  const shown = hit.slice(0, 6).map((f) => clean(f, 80))
  return `  ⚠ This PR changes ${hit.length} gate file(s): ${shown.join(', ')}${hit.length > shown.length ? `, +${hit.length - shown.length} more` : ''}${partial}.`
}

function runLine(a, lookup) {
  const what = a.action === 'rerun' ? 'Re-run' : 'Cancel'
  const target = a.run ? `run ${clean(a.run, 30)}` : a.job ? `job ${clean(a.job, 30)}` : 'a run picked interactively'
  if (!a.run) return `• ${what} workflow ${target}${a.repo ? ` in ${clean(a.repo)}` : ''}. A main run can deploy prod.`
  try {
    const r = lookup(['run', 'view', a.run, ...(a.repo ? ['--repo', a.repo] : []), '--json', 'workflowName,headBranch,event,displayTitle,status,conclusion'])
    const state = [r.status, r.conclusion].filter(Boolean).join('/')
    return `• ${what} ${target}: ${clean(r.workflowName, 50)} on ${clean(r.headBranch, 50)} (${clean(r.event, 20)}${state ? `, ${clean(state, 30)}` : ''}) '${clean(r.displayTitle, 70)}'.${r.headBranch === 'main' ? ' This is a main run: it can deploy prod.' : ''}`
  } catch (error) {
    return `• ${what} ${target}. Could not look it up (${clean(error instanceof Error ? error.message.split('\n')[0] : error, 100)}); a main run can deploy prod.`
  }
}
