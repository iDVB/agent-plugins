#!/usr/bin/env node
/**
 * Line filter: stdin -> stdout with credential-shaped runs replaced.
 *
 * Used as the sink the PreToolUse hook attaches to every Bash command, so a value that
 * a command prints never reaches the terminal, the transcript, or the model.
 *
 * Buffers by line so a token split across two chunk reads is still matched. A final
 * partial line is flushed on close.
 */
import { lineRedactor } from './lib/stream.mjs'

const r = lineRedactor((t) => process.stdout.write(t))

process.stdin.setEncoding('utf8')
process.stdin.on('data', (c) => r.push(c))
process.stdin.on('end', () => {
  const hitCount = r.end()
  if (hitCount > 0 && process.env.SECRET_GUARD_NOTICE !== '0') {
    process.stdout.write(`\n[secret-guard] redacted ${hitCount} credential-shaped value(s) from this output.\n`)
  }
})
