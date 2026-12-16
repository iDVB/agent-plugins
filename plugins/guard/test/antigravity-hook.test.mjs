import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { it } from 'node:test'

import { PASS, handle, toToolCall } from '../scripts/antigravity-hook.mjs'

const main = () => 'main\t3\tT\tu'

it('Antigravity: a main merge is force_ask; anything else is its normal ask flow, never allow or deny', () => {
  const run = (CommandLine) => handle('pre', { toolCall: { name: 'run_command', args: { CommandLine } }, cwd: '/tmp' }, {}, { read: main })
  assert.equal(run('gh pr merge 3').decision, 'force_ask')
  assert.deepEqual(run('ls'), PASS)
  assert.deepEqual(handle('pre', { toolCall: { name: 'write_to_file', args: {} } }), PASS)
})

it('Antigravity: maps mcp_<server>_merge_pull_request to the Claude tool name', () => {
  assert.equal(toToolCall({ toolCall: { name: 'mcp_github_merge_pull_request', args: {} } }).toolName, 'mcp__github__merge_pull_request')
})

it('the root hooks.json runs the adapter for shell and GitHub MCP calls', () => {
  const hooks = JSON.parse(readFileSync(new URL('../hooks.json', import.meta.url), 'utf8'))
  assert.match(hooks['guard-asks'].PreToolUse[0].matcher, /run_command/)
})
