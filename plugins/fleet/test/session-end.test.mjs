import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { findAgent, parseArgs } from '../scripts/session-end.mjs'

const tree = (rows) => (pid) => rows[pid] ?? null

test('finds the nearest agent CLI above the process, by basename', () => {
  const row = tree({ 50: { ppid: 40, comm: 'node' }, 40: { ppid: 30, comm: '/bin/zsh' }, 30: { ppid: 20, comm: '/opt/bin/claude' }, 20: { ppid: 1, comm: 'zsh' } })
  assert.deepEqual(findAgent(50, row), { pid: 30, name: 'claude' })
})

test('codex too; none found → null; the process itself never counts', () => {
  assert.deepEqual(findAgent(5, tree({ 5: { ppid: 4, comm: 'sh' }, 4: { ppid: 1, comm: 'codex' } })), { pid: 4, name: 'codex' })
  assert.equal(findAgent(5, tree({ 5: { ppid: 4, comm: 'claude' }, 4: { ppid: 1, comm: 'zsh' } })), null)
  assert.equal(findAgent(5, tree({ 5: { ppid: 4, comm: 'sh' } })), null)
})

test('args: default 5 s, --delay, --dry-run, bad values rejected', () => {
  assert.deepEqual(parseArgs([]), { delay: 5, dryRun: false })
  assert.deepEqual(parseArgs(['--delay', '2', '--dry-run']), { delay: 2, dryRun: true })
  assert.throws(() => parseArgs(['--delay', 'x']))
  assert.throws(() => parseArgs(['--delay', '9999']))
  assert.throws(() => parseArgs(['--now']))
})

test('outside an agent CLI the command stops nothing (exit 3 or a dry-run line)', () => {
  const r = spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/session-end.mjs', import.meta.url)), '--dry-run'], { encoding: 'utf8' })
  assert.ok(r.status === 3 || /^would stop /.test(r.stdout), r.stderr)
})
