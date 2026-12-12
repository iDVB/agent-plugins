import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import { handle, toToolCall } from '../scripts/antigravity-hook.mjs'

const send = ['herdr', 'pane', 'send-text', 'w1:p2', 'hi'].join(' ')

describe('antigravity adapter', () => {
  it('maps run_command to the Bash shape', () => {
    assert.deepEqual(toToolCall({ toolCall: { name: 'run_command', args: { CommandLine: 'ls' } } }), {
      toolName: 'Bash',
      toolInput: { command: 'ls' },
    })
  })

  it('denies typing into a focused pane in Antigravity terms', () => {
    const input = { toolCall: { name: 'run_command', args: { CommandLine: send } } }
    const out = handle('input-guard', input, { HERDR_ENV: '1' }, { isFocused: () => true })
    assert.equal(out.decision, 'deny')
    assert.match(out.reason, /focus/)
    // agy reads {} as a deny, so no objection is agy's normal flow (ask), never allow
    assert.deepEqual(handle('input-guard', input, { HERDR_ENV: '1' }, { isFocused: () => false }), { decision: 'ask' })
    const ls = { toolCall: { name: 'run_command', args: { CommandLine: 'ls' } } }
    assert.deepEqual(handle('input-guard', ls, {}), { decision: 'ask' })
  })

  it('injects active trials as a system message at session start', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-trials-'))
    const file = join(dir, 'trials.md')
    writeFileSync(file, '## t1\nStatus: active (2026-12-12)\n- New way: x\n')
    const out = handle('trials', {}, { FLEET_TRIALS_FILE: file })
    assert.match(out.injectSteps[0].systemMessage.systemMessage, /^- t1: x$/m)
    assert.deepEqual(handle('trials', {}, { FLEET_TRIALS_FILE: join(dir, 'none.md') }), {})
  })
})
