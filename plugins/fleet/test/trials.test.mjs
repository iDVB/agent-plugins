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

test('#236: audiences, the loadout gate, the role line, and every start line ≤200 chars', async () => {
  const { activeTrials, context, startText, RULE } = await import('../scripts/trials.mjs')
  const text = '## a\nStatus: active\n- Audience: coordinator\n- New way: A\n## b\nStatus: active\n- Audience: worker\n- New way: B\n## c\nStatus: active\n- New way: C\n'
  assert.deepEqual(activeTrials(text, 'worker').map((s) => s.slice(3, 4)), ['b', 'c'])
  assert.deepEqual(activeTrials(text, 'coordinator').map((s) => s.slice(3, 4)), ['a', 'c'])
  const dir = mkdtempSync(join(tmpdir(), 'fleet-tr236-'))
  writeFileSync(join(dir, 't.md'), text)
  const env = { FLEET_TRIALS_FILE: join(dir, 't.md') }
  assert.match(context(env), /- c: C/)
  assert.equal(context({ ...env, FLEET_LOADOUT_HOOKS: 'usage' }), '')
  assert.match(context({ ...env, FLEET_LOADOUT_HOOKS: 'trials,role' }), /- a: A/)
  const out = startText({ ...env, FLEET_LOADOUT: 'base+browser', FLEET_AGENT_NAME: 'fe-test', FLEET_COORDINATOR: 'feat-x' })
  // #449: <task>@<place>; the place is this checkout's branch or folder
  assert.match(out.split('\n')[0], /^Fleet: you are fe-test(@[\w.-]+)?, loadout base\+browser; coordinator feat-x\./)
  assert.ok(RULE.length <= 200, `RULE ${RULE.length}`)
  for (const line of out.split('\n')) assert.ok(line.length <= 200, line)
})
