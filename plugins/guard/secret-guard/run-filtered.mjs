#!/usr/bin/env node
/**
 * Run a shell command with its stdout and stderr filtered for credentials.
 *
 *   run-filtered.mjs <command-string>
 *
 * Why a wrapper process rather than in-shell redirection:
 *
 *  - Attaching filters in-shell needs either a pipe (loses stderr separation and the
 *    exit code) or process substitution / FIFOs (needs `wait`, which HANGS whenever the
 *    command backgrounds anything — verified in bash AND zsh with `sleep 20 & echo x`
 *    and `nohup … &`).
 *  - The usual reason to stay in-shell is to preserve `cd` and `export` across calls.
 *    That reason does not apply: Claude Code resets cwd and gives each Bash call a fresh
 *    environment, verified directly. So there is nothing to preserve.
 *  - Exiting on the CHILD's exit (not on pipe EOF) means an inherited daemon can never
 *    hang the call, without needing a watchdog at all.
 *
 * Known limitation, deliberately accepted: the command runs in a fresh non-interactive
 * shell, so shell FUNCTIONS defined only in the caller's session are not visible. That
 * fails loudly ("command not found"), never silently.
 */
import { spawn } from 'node:child_process'
import { Transform } from 'node:stream'

import { redact } from './lib/patterns.mjs'

const command = process.argv[2]
if (typeof command !== 'string') {
  process.stderr.write('run-filtered: expected a command string\n')
  process.exit(2)
}

const shell = process.env.SECRET_GUARD_SHELL || process.env.SHELL || '/bin/bash'
let hits = 0

/** Line-buffered so a token split across two reads is still matched. */
function makeFilter() {
  let carry = ''
  return new Transform({
    transform(chunk, _enc, cb) {
      carry += chunk.toString('utf8')
      const parts = carry.split('\n')
      carry = parts.pop() ?? ''
      if (parts.length === 0) return cb()
      let out = ''
      for (const line of parts) {
        const r = redact(`${line}\n`)
        hits += r.hits.reduce((n, h) => n + h.count, 0)
        out += r.text
      }
      cb(null, out)
    },
    flush(cb) {
      if (carry === '') return cb()
      const r = redact(carry)
      hits += r.hits.reduce((n, h) => n + h.count, 0)
      cb(null, r.text)
    },
  })
}

const child = spawn(shell, ['-c', command], { stdio: ['inherit', 'pipe', 'pipe'] })

const outFilter = makeFilter()
const errFilter = makeFilter()
child.stdout.pipe(outFilter).pipe(process.stdout, { end: false })
child.stderr.pipe(errFilter).pipe(process.stderr, { end: false })

child.on('error', (err) => {
  process.stderr.write(`run-filtered: could not start ${shell}: ${err.message}\n`)
  process.exit(127)
})

child.on('exit', (code, signal) => {
  // End the filters so any partial final line is flushed, then leave immediately.
  // A daemon that inherited the pipes may still hold them open; that must not block us.
  child.stdout.unpipe(outFilter)
  child.stderr.unpipe(errFilter)
  outFilter.end()
  errFilter.end()

  const finish = () => {
    if (hits > 0 && process.env.SECRET_GUARD_NOTICE !== '0') {
      process.stderr.write(`[secret-guard] redacted ${hits} credential-shaped value(s) from this output.\n`)
    }
    process.exit(signal ? 128 : (code ?? 0))
  }
  // One tick for the flush to land on stdout/stderr, then go.
  setTimeout(finish, 15)
})
