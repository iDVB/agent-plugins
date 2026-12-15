#!/usr/bin/env node
/**
 * session-end: end the agent session that runs this command, a few seconds from now, so the session can finish
 * its last reply first (#223, used by /park). It walks up the process tree to the nearest agent CLI (`claude`,
 * `codex`, `agy`, `gemini`) and sends it SIGTERM from a detached `sleep N; kill` child. The pane's shell stays, so
 * the Herdr workspace never empties, and the session can be resumed by name later.
 *
 *   session-end [--delay <seconds, default 5>] [--dry-run]
 *
 * --dry-run prints the pid and name it would stop. Exit 3 when no agent CLI is found among the ancestors.
 */
import { execFileSync, spawn } from 'node:child_process'
import { isMain } from './lib/is-main.mjs'

export const AGENTS = ['claude', 'codex', 'agy', 'gemini']

/** `ps` row for a pid → { ppid, comm }, or null. */
export function psRow(pid) {
  try {
    const out = execFileSync('ps', ['-o', 'ppid=,comm=', '-p', String(pid)], { encoding: 'utf8' }).trim()
    const m = out.match(/^(\d+)\s+(.+)$/)
    return m ? { ppid: Number(m[1]), comm: m[2] } : null
  } catch {
    return null
  }
}

/** Nearest ancestor of `pid` (itself excluded) whose command basename is an agent CLI. */
export function findAgent(pid, row = psRow) {
  let cur = row(pid)?.ppid
  for (let i = 0; cur && cur > 1 && i < 64; i++) {
    const r = row(cur)
    if (!r) return null
    const base = r.comm.split('/').pop()
    if (AGENTS.includes(base)) return { pid: cur, name: base }
    cur = r.ppid
  }
  return null
}

export function parseArgs(argv) {
  const opts = { delay: 5, dryRun: false }
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--dry-run') opts.dryRun = true
    else if (argv[i] === '--delay') opts.delay = Number(argv[++i])
    else throw new Error(`unknown argument: ${argv[i]}`)
  }
  if (!Number.isFinite(opts.delay) || opts.delay < 0 || opts.delay > 600) throw new Error('--delay: 0–600 seconds')
  return opts
}

if (isMain(import.meta.url)) {
  let opts
  try {
    opts = parseArgs(process.argv.slice(2))
  } catch (e) {
    console.error(`session-end: ${e.message}`)
    process.exit(2)
  }
  const agent = findAgent(process.pid)
  if (!agent) {
    console.error('session-end: no agent CLI (claude, codex, agy, gemini) above this process; nothing to stop')
    process.exit(3)
  }
  if (opts.dryRun) {
    console.log(`would stop ${agent.name} pid ${agent.pid} in ${opts.delay}s`)
  } else {
    const child = spawn('sh', ['-c', `sleep ${opts.delay}; kill -TERM ${agent.pid}`], { detached: true, stdio: 'ignore' })
    child.unref()
    console.log(`${agent.name} (pid ${agent.pid}) stops in ${opts.delay}s; the pane's shell stays`)
  }
}
