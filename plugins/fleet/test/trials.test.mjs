import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { activeTrials, context, trialsPath } from '../scripts/trials.mjs'

const SCRIPT = fileURLToPath(new URL('../scripts/trials.mjs', import.meta.url))
const FILE = `# Trials

## idle-notice
Status: active
- Started: 2026-12-11
- New way: SendMessage notify_when_idle.
- Edge: same account only.

## one-name
Status: planned

## old-thing
Status: dropped 2026-12-01
`
const write = (text) => {
  const f = join(mkdtempSync(join(tmpdir(), 'fleet-trials-')), 'trials.md')
  writeFileSync(f, text)
  return f
}

test('path: env override, then XDG, then ~/.config', () => {
  assert.equal(trialsPath({ FLEET_TRIALS_FILE: '/x/t.md' }), '/x/t.md')
  assert.equal(trialsPath({ XDG_CONFIG_HOME: '/c' }), '/c/fleet/trials.md')
  assert.equal(trialsPath({ HOME: '/h' }), '/h/.config/fleet/trials.md')
})

test('only active sections, without their Status line', () => {
  const a = activeTrials(FILE)
  assert.equal(a.length, 1)
  assert.match(a[0], /^## idle-notice\n- Started/)
})

test('prints the rule and active trials; nothing when missing or none active', () => {
  const out = context({ FLEET_TRIALS_FILE: write(FILE) })
  assert.match(out, /keep trying, or go back\?/)
  assert.match(out, /^- idle-notice \(since 2026-12-11\): SendMessage notify_when_idle\.$/m)
  assert.doesNotMatch(out, /Edge: same account/)
  assert.doesNotMatch(out, /one-name|old-thing/)
  assert.equal(context({ FLEET_TRIALS_FILE: '/nonexistent/trials.md' }), '')
  assert.equal(context({ FLEET_TRIALS_FILE: write('## a\nStatus: planned\n') }), '')
})

test('hook process exits 0 with an empty environment', () => {
  const r = spawnSync(process.execPath, [SCRIPT], { env: {} })
  assert.equal(r.status, 0)
})
