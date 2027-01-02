#!/usr/bin/env node
/**
 * The coordinator's questions pane (#687): a Herdr pane to the right running the board's status-pane.mjs on this
 * tree's questions file (`.fleet/questions/questions.json`), with the board's cards under them while `/board watch` is
 * on. A script draws it; the agent only writes questions (`board ask`), never reads the pane.
 *
 *   questions-pane.mjs session   SessionStart hook: a coordinator inside Herdr opens the pane (detached, so the start
 *                                isn't held up); anyone else, nothing
 *   questions-pane.mjs open      open it now unless one is already open for this place; prints one line
 *
 * One pane per tree: the pane titles itself `fleet-questions:<tree folder>`, and `open` looks for that title in the
 * workspace first. Never fails the session: errors print one line (open) or nothing (session).
 */
import { execFileSync, spawn } from 'node:child_process'
import { basename } from 'node:path'
import { fileURLToPath } from 'node:url'

import { questionsPathFor } from '../skills/board/lib/questions.mjs'
import { defaultStatePath } from '../skills/board/lib/state.mjs'
import { isMain } from './lib/is-main.mjs'
import { isCoordinatorSession } from './registry.mjs'

const PANE_SCRIPT = fileURLToPath(new URL('../skills/board/status-pane.mjs', import.meta.url))

const runDefault = (cmd, args, cwd) =>
  execFileSync(cmd, args, { encoding: 'utf8', timeout: 8000, cwd, stdio: ['ignore', 'pipe', 'ignore'] }).trim()

/** One pane per tree (#787): the title names the tree folder, not the branch, which changes with every PR. */
export const titleFor = (tree) => `fleet-questions:${tree}`

/** Single-quote for the shell line `herdr pane run` types. */
const sq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`

export function openPane({ env = process.env, cwd = process.cwd(), run = runDefault } = {}) {
  if (env.HERDR_ENV !== '1' || !env.HERDR_PANE_ID)
    return 'not in Herdr: no pane; `status-pane.mjs --print <board state> --questions <file>` prints them'
  const top = run('git', ['rev-parse', '--show-toplevel'], cwd)
  const branch = run('git', ['rev-parse', '--abbrev-ref', 'HEAD'], cwd)
  const state = defaultStatePath(top, branch)
  const title = titleFor(basename(top))
  const panes = JSON.parse(
    run('herdr', ['pane', 'list', ...(env.HERDR_WORKSPACE_ID ? ['--workspace', env.HERDR_WORKSPACE_ID] : [])]),
  )?.result?.panes
  const open = (Array.isArray(panes) ? panes : []).find((p) => String(p.terminal_title ?? '').includes(title))
  if (open) return `already open (pane ${open.pane_id})`
  const split = JSON.parse(
    run('herdr', ['pane', 'split', env.HERDR_PANE_ID, '--direction', 'right', '--cwd', top, '--no-focus']),
  )
  const id = split?.result?.pane?.pane_id
  if (!id) throw new Error('herdr pane split gave no pane id')
  const cmd = ['node', PANE_SCRIPT, state, '--questions', questionsPathFor(state), '--title', title].map(sq).join(' ')
  run('herdr', ['pane', 'run', id, cmd])
  return `opened pane ${id}`
}

/** SessionStart: only a coordinator inside Herdr, and only in the background. */
export function sessionHook({ env = process.env, detach = spawn } = {}) {
  if (env.HERDR_ENV !== '1' || !env.HERDR_PANE_ID || !isCoordinatorSession(env)) return false
  const child = detach(process.execPath, [fileURLToPath(import.meta.url), 'open'], {
    detached: true,
    stdio: 'ignore',
    env,
  })
  child.unref?.()
  return true
}

if (isMain(import.meta.url)) {
  const mode = process.argv[2]
  try {
    if (mode === 'session') sessionHook()
    else if (mode === 'open') console.log(openPane())
  } catch (e) {
    if (mode === 'open') console.log(`questions pane: ${String(e.message).split('\n')[0]}`)
  }
}
