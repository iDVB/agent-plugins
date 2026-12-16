import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { decide } from '../secret-guard/posttooluse.mjs'

// Built from parts so no credential-shaped literal sits in this file.
const TOKEN = ['ghp', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'].join('_')

describe('PostToolUse redaction (kept by #440; never blocks)', () => {
  it('redacts a Bash result in place, keeping its shape', () => {
    const out = decide({ tool_name: 'Bash', tool_response: { stdout: `token ${TOKEN}\n`, stderr: '', interrupted: false, isImage: false } })
    const r = out.hookSpecificOutput.updatedToolOutput
    assert.deepEqual(Object.keys(r), ['stdout', 'stderr', 'interrupted', 'isImage'])
    assert.ok(!r.stdout.includes(TOKEN))
    assert.equal(r.interrupted, false)
    assert.ok(!('decision' in out))
  })

  it('redacts a string result and an MCP result', () => {
    assert.ok(!decide({ tool_name: 'Read', tool_response: `x ${TOKEN}` }).hookSpecificOutput.updatedToolOutput.includes(TOKEN))
    const mcp = decide({ tool_name: 'mcp__x__y', tool_response: [{ type: 'text', text: TOKEN }] }).hookSpecificOutput
    assert.ok(!JSON.stringify(mcp.updatedMCPToolOutput).includes(TOKEN))
  })

  it('says nothing when there is nothing to redact', () => {
    assert.equal(decide({ tool_name: 'Bash', tool_response: { stdout: 'ok', stderr: '' } }), null)
  })

  it('Codex: hands back the redacted text in place of the result', () => {
    const out = decide({ tool_name: 'exec_command', tool_response: { output: `t ${TOKEN}` } }, { harness: 'codex' })
    assert.equal(out.decision, 'block')
    assert.ok(!out.reason.includes(TOKEN))
  })
})
