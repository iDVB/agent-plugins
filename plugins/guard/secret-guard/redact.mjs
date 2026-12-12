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
import { redact } from './lib/patterns.mjs'

let carry = ''
let hitCount = 0

function emit(chunkText, { final = false } = {}) {
  carry += chunkText
  let lines
  if (final) {
    lines = [carry]
    carry = ''
  } else {
    const parts = carry.split('\n')
    carry = parts.pop() ?? ''
    if (parts.length === 0) return
    lines = parts.map((l) => `${l}\n`)
  }
  for (const line of lines) {
    if (line === '') continue
    const { text, hits } = redact(line)
    hitCount += hits.reduce((n, h) => n + h.count, 0)
    process.stdout.write(text)
  }
}

process.stdin.setEncoding('utf8')
process.stdin.on('data', (c) => emit(c))
process.stdin.on('end', () => {
  emit('', { final: true })
  if (hitCount > 0 && process.env.SECRET_GUARD_NOTICE !== '0') {
    process.stdout.write(`\n[secret-guard] redacted ${hitCount} credential-shaped value(s) from this output.\n`)
  }
})
