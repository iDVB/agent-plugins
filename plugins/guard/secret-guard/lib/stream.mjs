/**
 * A line-buffered redactor for a stream: `push(chunk)` writes every complete line redacted, `end()` flushes the last
 * partial line. Lines are buffered so a value split across two reads is still matched. `extraValues` are exact strings
 * to scrub (the values `secret run` injected, #464); they stay in this process and are never written anywhere.
 */
import { redact } from './patterns.mjs'

/** The exact strings to scrub for each injected value: the value, its JSON-escaped form and each long line of it. */
export function valueVariants(values) {
  const out = new Set()
  for (const v of values) {
    if (typeof v !== 'string' || v.length < 8) continue
    out.add(v)
    const json = JSON.stringify(v).slice(1, -1)
    if (json !== v) out.add(json)
    for (const line of v.split(/\r?\n/)) if (line.trim().length >= 16) out.add(line.trim())
  }
  // Longest first, so a value that contains another is replaced whole.
  return [...out].sort((a, b) => b.length - a.length)
}

export function lineRedactor(write, { extraValues = [] } = {}) {
  let carry = ''
  let hits = 0
  const one = (line) => {
    if (line === '') return
    const r = redact(line, { extraValues })
    hits += r.hits.reduce((n, h) => n + h.count, 0)
    write(r.text)
  }
  return {
    push(chunk) {
      carry += chunk
      const parts = carry.split('\n')
      carry = parts.pop() ?? ''
      for (const p of parts) one(`${p}\n`)
    },
    end() {
      one(carry)
      carry = ''
      return hits
    },
  }
}
