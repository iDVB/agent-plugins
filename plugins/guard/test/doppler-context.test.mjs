import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { context, readSetup } from '../scripts/doppler-context.mjs'

const repo = (files) => {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-doppler-'))
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text)
  return dir
}

test('no doppler.yaml: says nothing', () => {
  assert.equal(context(repo({})), '')
})

test('reads project and config, flat or listed', () => {
  assert.deepEqual(readSetup('setup:\n  project: global\n  config: dev\n'), { project: 'global', config: 'dev' })
  assert.deepEqual(readSetup('setup:\n  - path: .\n    project: "web"\n    config: dev_x\n'), { project: 'web', config: 'dev_x' })
})

test('dev config: points at the skill, names the helper from fleet.config.json', () => {
  const out = context(repo({ 'doppler.yaml': 'setup:\n  project: global\n  config: dev\n', 'fleet.config.json': '{"doppler":{"helper":"mysecret"}}' }))
  assert.match(out, /global\/dev/)
  assert.match(out, /guard:doppler/)
  assert.match(out, /`mysecret run --`/)
  assert.doesNotMatch(out, /WARNING/)
})

test('prod config: warns and gives the fix (#214: point the root doppler.yaml at dev)', () => {
  const out = context(repo({ 'doppler.yaml': 'setup:\n  project: global\n  config: prd\n' }))
  assert.match(out, /WARNING: .*prd/)
  assert.match(out, /point the root doppler\.yaml at a dev config/)
  assert.match(out, /`--config prd` the person runs/)
  assert.match(out, /`--config dev`/)
})
