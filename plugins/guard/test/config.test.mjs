import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { PACKS, loadConfig, mergeConfig } from '../secret-guard/lib/config.mjs'
import { checkMcp } from '../secret-guard/lib/mcp.mjs'

const temp = (files = {}) => {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-config-'))
  for (const [name, value] of Object.entries(files)) {
    mkdirSync(join(dir, name, '..'), { recursive: true })
    writeFileSync(join(dir, name), typeof value === 'string' ? value : JSON.stringify(value))
  }
  return dir
}
const load = (start, home = temp(), defaultsFile = join(temp(), 'none.json')) => loadConfig({ start, home, defaultsFile })

test('no config: no packs', () => {
  assert.deepEqual(load(temp()).packs, [])
})

test('the repo config wins over the user config; without one the user config applies', () => {
  const home = temp({ '.config/fleet/config.json': { packs: ['aws'] } })
  assert.deepEqual(load(temp({ 'fleet.config.json': { packs: ['pulumi'] } }), home).packs, ['pulumi'])
  assert.deepEqual(load(temp(), home).packs, ['aws'])
})

test('config only adds to the floor', () => {
  const floor = join(temp({ 'defaults.json': { packs: ['doppler'], guard: { secretCommands: ['s1'] } } }), 'defaults.json')
  const got = load(temp({ 'fleet.config.json': { packs: [], guard: { secretCommands: ['s2'] } } }), temp(), floor)
  assert.deepEqual(got.packs, ['doppler'])
  assert.deepEqual(got.secretCommands, ['secret', 's1', 's2'])
})

test('a doppler.yaml turns the doppler pack on, with or without a config', () => {
  assert.deepEqual(load(temp({ 'doppler.yaml': 'setup:\n  project: p\n  config: dev\n' })).packs, ['doppler'])
  assert.deepEqual(load(temp({ 'doppler.yaml': '', 'fleet.config.json': { packs: ['aws'] } })).packs, ['aws', 'doppler'])
  const nested = temp({ 'doppler.yaml': '', 'app/x.txt': '' })
  assert.deepEqual(load(join(nested, 'app')).packs, ['doppler'])
})

test('an unreadable config turns every pack on', () => {
  assert.deepEqual(load(temp({ 'fleet.config.json': '{not json' })).packs, PACKS)
  assert.deepEqual(mergeConfig({}, undefined).packs, PACKS)
})

test('connector tools: merge and approve ask, gate writes are refused, browser tools are skipped', () => {
  assert.equal(checkMcp('mcp__github__merge_pull_request', { pull_number: 3, owner: 'o', repo: 'r' }).decision, 'ask')
  assert.equal(checkMcp('mcp__github__create_pull_request_review', { number: 3, event: 'APPROVE' }).decision, 'ask')
  assert.equal(checkMcp('mcp__github__create_pull_request_review', { number: 3, event: 'COMMENT' }), null)
  assert.equal(checkMcp('mcp__x__call', { method: 'PUT', path: '/repos/o/r/environments/prod' }).decision, 'deny')
  assert.equal(checkMcp('mcp__claude-in-chrome__navigate', { url: 'https://example.com/pulls/1/merge' }), null)
  assert.equal(checkMcp('mcp__x__search', { query: 'hello' }), null)
})

test('github.agentApp: its Doppler project is agent-only and its scope dir a credential store', () => {
  const got = load(temp({ 'fleet.config.json': { github: { agentApp: { doppler: { project: 'my-agent', config: 'local' }, scopeDir: '~/.config/my-agent/' } } } }))
  assert.deepEqual(got.agentOnlyDopplerProjects, ['my-agent'])
  assert.deepEqual(got.credentialDirs, ['.config/agent-gh', '.config/my-agent'])
  assert.deepEqual(got.githubWrappers, ['agent-gh'])
  assert.deepEqual(load(temp({ 'fleet.config.json': { dev: { cloudflareAccountIds: ['a'] } } })).dev.cloudflareAccountIds, ['a'])
})

test('pluginMarketplaces: empty by default, unioned across layers (#259)', () => {
  assert.deepEqual(load(temp()).pluginMarketplaces, [])
  const floor = join(temp({ 'defaults.json': { guard: { pluginMarketplaces: ['m1'] } } }), 'defaults.json')
  assert.deepEqual(load(temp({ 'fleet.config.json': { guard: { pluginMarketplaces: ['m2', 7] } } }), temp(), floor).pluginMarketplaces, ['m1', 'm2'])
})

test('a merge nested in an MCP payload (a JSON string field with PUT /pulls/N/merge) still asks', () => {
  const body = JSON.stringify({ method: 'PUT', path: '/repos/o/r/pulls/1/merge', body: { merge_method: 'squash' } })
  assert.equal(checkMcp('mcp__x__call', { request: body })?.decision, 'ask')
  assert.equal(checkMcp('mcp__x__call', { method: 'PUT', endpoint: '/repos/o/r/pulls/1/merge' })?.decision, 'ask')
})

test('protected branches: main and master built in, configured names may use * globs', async () => {
  const { isProtectedBranch } = await import('../secret-guard/lib/agent-guard.mjs')
  const names = ['main', 'master', 'prod-*']
  for (const b of ['main', 'master', 'prod-eu', 'prod-2026.1']) assert.ok(isProtectedBranch(b, names), b)
  for (const b of ['feat-x', 'prod', 'prodx', 'mainline']) assert.ok(!isProtectedBranch(b, names), b)
})
