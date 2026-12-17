#!/usr/bin/env node
/**
 * Runs `doppler login …` and passes its output through, and when the auth code appears, repeats it on a line of
 * its own and in a macOS notification (#479): the code is easy to lose in collapsed tool output. The code is not
 * a secret (the browser shows it too, for matching); it is never put on the clipboard (`--no-copy`).
 * GUARD_LOGIN_FOR names what the login is for (the notification's text).
 */
import { spawn } from 'node:child_process'

import { notify } from './notify.mjs'

const CODE = /auth code(?:\s+is)?[^a-z]*([a-z]+(?:[_-][a-z]+){3,9})\b/i
const child = spawn('doppler', process.argv.slice(2), { stdio: ['inherit', 'pipe', 'inherit'] })
let seen = ''
let shown = false
child.stdout.on('data', (chunk) => {
  process.stdout.write(chunk)
  if (shown) return
  seen += chunk.toString('utf8')
  const m = CODE.exec(seen)
  if (!m) return
  shown = true
  process.stdout.write(`\n>>> Doppler login code: ${m[1]}  (it must match the one in the browser)\n\n`)
  notify(`Doppler login code: ${m[1]}`, process.env.GUARD_LOGIN_FOR || 'Approve it in the browser.')
})
child.on('error', (e) => {
  console.error(`doppler did not run (${e.code ?? e.message})`)
  process.exit(127)
})
child.on('exit', (code, signal) => process.exit(signal ? 1 : (code ?? 1)))
