import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { contextTokens, transcriptPath } from '../scripts/session-tokens.mjs'

const usage = (u) => JSON.stringify({ type: 'assistant', message: { usage: u } })

test('last usage line wins; input + cache read + cache creation', () => {
  const text = [usage({ input_tokens: 9, cache_read_input_tokens: 9 }), '{"type":"user"}', usage({ input_tokens: 2, cache_read_input_tokens: 1000, cache_creation_input_tokens: 50, output_tokens: 7 }), '{"type":"user"}'].join('\n')
  assert.equal(contextTokens(text), 1052)
  assert.equal(contextTokens('{"type":"user"}\n'), null)
})

test('finds <id>.jsonl in any project folder; rejects ids that are not ids', () => {
  const home = mkdtempSync(join(tmpdir(), 'fleet-st-'))
  mkdirSync(join(home, 'projects', '-x'), { recursive: true })
  writeFileSync(join(home, 'projects', '-x', 'abcdef12-3456.jsonl'), usage({ input_tokens: 1 }))
  assert.equal(transcriptPath('abcdef12-3456', { CLAUDE_CONFIG_DIR: home }), join(home, 'projects', '-x', 'abcdef12-3456.jsonl'))
  assert.equal(transcriptPath('missing-0000', { CLAUDE_CONFIG_DIR: home }), null)
  assert.equal(transcriptPath('../../etc/passwd', { CLAUDE_CONFIG_DIR: home }), null)
})
