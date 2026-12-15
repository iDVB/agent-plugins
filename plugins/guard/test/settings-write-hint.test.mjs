import assert from 'node:assert/strict'
import { test } from 'node:test'
import { checkCommand } from '../secret-guard/lib/agent-guard.mjs'
test('settings-write denial names the ask path', () => {
  let r; try { r = checkCommand("sed -i '' s/a/b/ fleet.config.json", { cwd: '/tmp' }) } catch (e) { r = e }
  assert.match(JSON.stringify(r ?? ''), /Edit or Write tool/)
})

test('prettier --check reads a config file; --write and plain prettier still count as writes; runners unwrap', () => {
  const cwd = '/tmp'
  const id = (c) => { try { return checkCommand(c, { cwd })?.id ?? null } catch (e) { return e.message } }
  for (const c of ['prettier --check fleet.config.json', 'npx prettier -c fleet.config.json', 'pnpm exec prettier --list-different fleet.config.json']) assert.equal(id(c), null, c)
  for (const c of ['prettier --write fleet.config.json', 'prettier --check --write fleet.config.json', 'pnpm exec prettier fleet.config.json', 'npx sed -i s/a/b/ fleet.config.json']) assert.equal(id(c), 'settings-write', c)
})

test('a real fleet-update run asks the person; a dry run or help passes; marketplace add stays denied', () => {
  const hit = (c) => checkCommand(c, { cwd: '/tmp' })
  for (const c of ['fleet-update v0.40.0 --yes', 'sh /x/fleet/0.40.0/bin/fleet-update --yes --cleanup', 'node /x/plugins/fleet/scripts/update.mjs latest --yes']) {
    const r = hit(c)
    assert.equal(r?.decision, 'ask', c)
    assert.equal(r.asks[0].id, 'fleet-update', c)
  }
  assert.match(hit('fleet-update v0.40.0 --yes --cleanup').asks[0].why, /to v0\.40\.0.*per-folder plugin records/)
  for (const c of ['fleet-update v0.40.0 --dry-run', 'fleet-update --help']) assert.equal(hit(c), null, c)
  assert.equal(hit('claude plugin marketplace add o/r#v1').id, 'harness-config')
})

test('claude -l <loadout> / --role (the fleet launcher flags) is a loadout launch judged by the spawn list', () => {
  const id = (c, env) => checkCommand(c, { cwd: '/tmp', hookEnv: env })?.id ?? null
  const coord = { FLEET_LOADOUT: 'coordinator', FLEET_SPAWN: '*' }
  const base = { FLEET_LOADOUT: 'base', FLEET_SPAWN: 'base' }
  for (const c of ['claude -l coordinator -c', 'claude --role coordinator', 'herdr pane run w1:p1 "claude -l coordinator --resume x"']) assert.equal(id(c, coord), null, c)
  assert.equal(id('claude', coord), 'loadout-spawn')
  assert.equal(id('claude -l base', base), null)
  for (const c of ['claude -l coordinator', 'claude --role coordinator', 'claude -l base --add comms']) assert.equal(id(c, base), 'loadout-spawn', c)
})
