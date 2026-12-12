import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

const read = (p) => readFileSync(new URL(`../skills/coordinate/${p}`, import.meta.url), 'utf8')

test('coordinate keeps its body ≤2.2k chars and carries the loadout rule', () => {
  const skill = read('SKILL.md')
  assert.ok(skill.length <= 2200, `SKILL.md is ${skill.length} chars`)
  assert.match(skill, /loadout list --brief/)
  assert.match(skill, /\+browser/)
})

test('the spawn recipe starts agents through loadout exec, never a bare FLEET_ROLE prefix', () => {
  const spawn = read('references/spawn.md')
  assert.match(spawn, /<fleet>\/bin\/loadout exec <loadout> --role worker --coordinator/)
  assert.match(spawn, /--token loadout=<loadout>/)
  assert.doesNotMatch(spawn, /"FLEET_ROLE=worker claude/)
  assert.match(read('references/brief-template.md'), /^Loadout: /m)
})

test('park records each agent loadout and unpark restarts through loadout exec', () => {
  const park = read('../park/references/procedure.md')
  assert.match(park, /\| name +\| model +\| loadout +\|/)
  assert.match(park, /jq -r '\.use \/\/ empty' <worktree>\/\.fleet\/loadout\.json/)
  const unpark = read('../unpark/references/procedure.md')
  assert.match(unpark, /<fleet>\/bin\/loadout exec <loadout> --role worker --coordinator/)
  assert.match(unpark, /A blank column .* starts plain/s)
  assert.match(read('../tree/references/commands.md'), /--loadout L/)
  for (const s of ['park', 'unpark', 'tree']) assert.ok(read(`../${s}/SKILL.md`).length <= 2400, s)
})
